import {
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
    throw Error();
  const h = bytes.readUInt32BE(20),
    w = bytes.readUInt32BE(16);
  if (!w || !h || h > 1536 || w > 1536 || bytes[28] !== 0) throw Error();
  const img = pngjs.PNG.sync.read(bytes),
    code = jsQR(new Uint8ClampedArray(img.data), w, h);
  if (!code || code.data.length > 2048) throw Error();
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
      throw Error();
    return decodeQR(readFileSync(fd));
  } finally {
    closeSync(fd);
  }
}
const protocol = 'joule-android-v1';
function privateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (statSync(dir).mode & 0o077) throw Error();
}
export async function claim(q, { dir, origin, relayOrigin, request = fetch }) {
  privateDir(dir);
  if (
    !q ||
    q.v !== 1 ||
    q.origin !== origin ||
    new URL(origin).origin !== origin ||
    !origin.startsWith('https://') ||
    q.claimUrl !== origin + '/cua/join/android/claim' ||
    typeof q.ticket !== 'string' ||
    q.ticket.length > 512 ||
    !Number.isSafeInteger(q.expires) ||
    Date.now() >= q.expires ||
    q.expires > Date.now() + 600000
  )
    throw Error();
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
  if (!res.ok) throw Error();
  const b = await res.json();
  if (
    !/^android:[a-z0-9-]{1,48}$/.test(b.space) ||
    !relayOrigin.startsWith('wss://') ||
    new URL(relayOrigin).origin !== relayOrigin ||
    b.relay !== relayOrigin + '/relay/v1/connect'
  )
    throw Error();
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
        throw Error();
      const value = readFileSync(fd, 'utf8').trim();
      if (!value || /[\r\n]/.test(value)) throw Error();
      return value;
    } finally {
      closeSync(fd);
    }
  }
  let seq = 0,
    session,
    version = '2025-11-25';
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
    if (note && [202, 204].includes(res.status)) return;
    if (!res.ok) throw Error();
    let bytes = 0,
      buffer = '';
    const decoder = new TextDecoder();
    const sse = res.headers
      .get('content-type')
      ?.startsWith('text/event-stream');
    for await (const chunk of res.body) {
      bytes += chunk.length;
      if (bytes > 7 * 1024 * 1024) throw Error();
      buffer += decoder.decode(chunk, { stream: true });
      if (sse) {
        let end;
        while ((end = /\r?\n\r?\n/.exec(buffer))) {
          const frame = buffer.slice(0, end.index);
          buffer = buffer.slice(end.index + end[0].length);
          const data = frame
            .split(/\r?\n/)
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trimStart())
            .join('\n');
          if (data) {
            const msg = JSON.parse(data);
            if (msg.id === id && msg.jsonrpc === '2.0' && msg.result)
              return msg.result;
          }
        }
      }
    }
    const msg = JSON.parse(buffer + decoder.decode());
    if (msg.id !== id || msg.jsonrpc !== '2.0' || !msg.result) throw Error();
    return msg.result;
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
        throw Error();
      version = init.protocolVersion;
      await rpc('notifications/initialized', {}, true);
      let cursor;
      const out = [],
        seen = new Set();
      do {
        const r = await rpc('tools/list', cursor ? { cursor } : {});
        if (!Array.isArray(r.tools) || seen.has(cursor) || seen.size >= 64)
          throw Error();
        seen.add(cursor);
        out.push(...r.tools);
        cursor = r.nextCursor;
        if (out.length > 256) throw Error();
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
      !/^[A-Za-z0-9_-]{1,64}\.png$/.test(file) ||
      !lstatSync(downloads).isDirectory()
    )
      throw Error();
    const qr = readQR(join(downloads, file));
    if (process.argv[2] === 'check-file') {
      if (
        qr.v !== 1 ||
        qr.probe !== 'joule-android-preflight' ||
        Object.keys(qr).length !== 2
      )
        throw Error();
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
      if (statSync(png).size > 2 * 1024 * 1024) throw Error();
      await claim(readQR(png), options);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    return;
  }
  if (process.argv[2] !== 'run') throw Error();
  const defaultCache = join(process.env.HOME, '.arc-lan-auth-v1');
  if (!process.env.ARC_TOKEN_FILE) {
    const d = lstatSync(defaultCache);
    if (
      !d.isDirectory() ||
      d.uid !== process.getuid() ||
      (d.mode & 0o777) !== 0o700
    )
      throw Error();
  }
  const route = JSON.parse(readFileSync(join(dir, 'route.json'))),
    key = createPrivateKey(readFileSync(join(dir, 'device.pem')));
  if (
    !route.relay.startsWith('wss://') ||
    route.relay !== process.env.JOULE_RELAY_ORIGIN + '/relay/v1/connect'
  )
    throw Error();
  for (;;) {
    try {
      await connect({
        url: route.relay,
        space: route.space,
        key,
        arc: localArc(
          process.env.ARC_TOKEN_FILE ||
            join(process.env.HOME, '.arc-lan-auth-v1', 'arc.key'),
        ),
      });
    } catch {}
    await new Promise((r) => setTimeout(r, 4000 + Math.random() * 2000));
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
)
  main().catch(() => {
    console.error(
      'Android operation failed; do not replay enrollment automatically',
    );
    process.exitCode = 1;
  });
