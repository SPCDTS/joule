import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  statSync,
  linkSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { Check } from 'typebox/value';

export const path = '/relay/v1/connect',
  protocol = 'joule-android-v1';
export const obj = (x) =>
  x !== null && typeof x === 'object' && !Array.isArray(x);
const denied = () => {
  throw Error('android_denied');
};
const canon = (x) =>
  Array.isArray(x)
    ? '[' + x.map(canon).join(',') + ']'
    : obj(x)
      ? '{' +
        Object.keys(x)
          .sort()
          .map((k) => JSON.stringify(k) + ':' + canon(x[k]))
          .join(',') +
        '}'
      : JSON.stringify(x);
export const digest = (x) =>
  createHash('sha256').update(canon(x)).digest('hex');
export const signed = (space, nonce) =>
  Buffer.from(['JOULE-ANDROID/1', space, nonce].join('\n'));
const hex = /^[a-f0-9]{64}$/,
  uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const read = (p) => JSON.parse(readFileSync(p, 'utf8'));
export function android({ http, state, policyFile, review, space, relay }) {
  if (!/^android:[a-z0-9-]{1,48}$/.test(space) || statSync(state).mode & 0o077)
    throw Error('bad configuration');
  const file = join(state, 'binding.json'),
    uses = join(state, 'used');
  mkdirSync(uses, { recursive: true, mode: 0o700 });
  function bound() {
    try {
      return read(file);
    } catch (e) {
      if (e.code === 'ENOENT') return;
      throw e;
    }
  }
  function control(p) {
    const prev = bound();
    if (p.action === 'ready') return { status: prev ? 'full' : 'ready' };
    if (
      p.action !== 'claim' ||
      !uuid.test(p.invitation) ||
      !hex.test(p.publicKey)
    )
      return { status: 'invalid' };
    if (prev) return { status: 'used' }; // once, even after restart
    const tmp = file + '.' + randomBytes(12).toString('hex');
    writeFileSync(
      tmp,
      JSON.stringify({ publicKey: p.publicKey, invitation: p.invitation }),
      { flag: 'wx', mode: 0o600 },
    );
    try {
      linkSync(tmp, file);
    } catch (e) {
      if (e.code === 'EEXIST') return { status: 'used' };
      throw e;
    } finally {
      unlinkSync(tmp);
    }
    return { status: 'ok', space, relay };
  }
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 8 * 1024 * 1024,
    perMessageDeflate: false,
    handleProtocols: (s) =>
      s.size === 1 && s.has(protocol) ? protocol : false,
  });
  let peer, waiting;
  function invalidate(p) {
    if (peer !== p) return;
    peer = undefined;
    if (waiting) {
      const w = waiting;
      waiting = undefined;
      clearTimeout(w.timer);
      w.reject(Error('outcome_unknown'));
    }
  }
  http.on('upgrade', (req, s, h) => {
    if (
      req.url !== path ||
      req.headers['sec-websocket-protocol'] !== protocol ||
      req.headers['x-cua-machine-id'] ||
      req.headers.origin ||
      !bound() ||
      wss.clients.size >= 4
    )
      return s.destroy();
    wss.handleUpgrade(req, s, h, (ws) => {
      const nonce = randomBytes(32).toString('hex'),
        timer = setTimeout(() => ws.terminate(), 5000);
      let p;
      let alive = true;
      const beat = setInterval(() => {
        if (!alive) return ws.terminate();
        alive = false;
        ws.ping();
      }, 25000);
      ws.on('pong', () => (alive = true));
      ws.on('error', () => ws.terminate());
      ws.once('close', () => {
        clearInterval(beat);
        clearTimeout(timer);
        if (p) invalidate(p);
      });
      ws.send(JSON.stringify({ type: 'challenge', nonce, space }));
      ws.on('message', (buf, binary) => {
        try {
          if (binary) denied();
          const m = JSON.parse(buf);
          if (!p) {
            const b = bound();
            if (
              peer ||
              m.type !== 'hello' ||
              m.space !== space ||
              !b ||
              !Array.isArray(m.tools) ||
              m.tools.length > 256 ||
              !m.tools.length
            )
              denied();
            const k = createPublicKey({
              key: Buffer.concat([
                Buffer.from('302a300506032b6570032100', 'hex'),
                Buffer.from(b.publicKey, 'hex'),
              ]),
              format: 'der',
              type: 'spki',
            });
            if (
              !verify(
                null,
                signed(space, nonce),
                k,
                Buffer.from(m.sig, 'base64'),
              )
            )
              denied();
            const tools = new Map();
            for (const t of m.tools) {
              if (
                !/^android_[a-zA-Z0-9_]{1,110}$/.test(t.name) ||
                !obj(t.inputSchema) ||
                tools.has(t.name)
              )
                denied();
              tools.set(t.name, t);
            }
            p = peer = { ws, tools, key: b.publicKey };
            clearTimeout(timer);
            ws.send(JSON.stringify({ type: 'ready' }));
            return;
          }
          if (
            peer !== p ||
            !waiting ||
            m.id !== waiting.id ||
            m.type !== 'reply'
          )
            denied();
          const w = waiting;
          waiting = undefined;
          clearTimeout(w.timer);
          if (!obj(m.result) || !Array.isArray(m.result.content)) {
            w.reject(Error('outcome_unknown'));
            return;
          }
          w.resolve(m.result);
        } catch {
          ws.terminate();
        }
      });
    });
  });
  function permitted(scope, name) {
    if (!hex.test(scope) || !peer || bound()?.publicKey !== peer.key) return;
    const t = peer.tools.get(name),
      r = Object.hasOwn(review, name) && review[name];
    if (
      !t ||
      !r ||
      !['read', 'interaction', 'sensitive'].includes(r.tier) ||
      digest(t) !== r.signature
    )
      return;
    const g = read(policyFile)?.[scope]?.[space]?.[name],
      now = Date.now();
    if (
      !obj(g) ||
      !uuid.test(g.version) ||
      !Number.isSafeInteger(g.start) ||
      !Number.isSafeInteger(g.end) ||
      now < g.start ||
      now >= g.end ||
      g.end - g.start > (r.tier === 'read' ? 300000 : 120000) ||
      !Number.isInteger(g.uses) ||
      g.uses < 1 ||
      g.uses > (r.tier === 'read' ? 8 : 1) ||
      (r.tier !== 'read' && !hex.test(g.args || ''))
    )
      return;
    return g;
  }
  async function invoke(scope, name, args) {
    if (!hex.test(scope) || !obj(args)) denied();
    if (name === 'list_devices' || name === 'list_tools') {
      if (
        name === 'list_tools'
          ? args.space !== space || Object.keys(args).length !== 1
          : Object.keys(args).length
      )
        denied();
      const allowed = peer
        ? [...peer.tools.values()].filter((t) => permitted(scope, t.name))
        : [];
      const value =
        name === 'list_devices'
          ? { devices: allowed.length ? [{ space, online: true }] : [] }
          : { tools: allowed };
      return {
        content: [{ type: 'text', text: JSON.stringify(value) }],
        structuredContent: value,
      };
    }
    if (
      name !== 'call_tool' ||
      args.space !== space ||
      !obj(args.arguments) ||
      typeof args.tool !== 'string' ||
      Object.keys(args).length !== 3
    )
      denied();
    const g = permitted(scope, args.tool);
    if (
      !g ||
      (g.args && g.args !== digest(args.arguments)) ||
      waiting ||
      !Check(peer.tools.get(args.tool).inputSchema, args.arguments)
    )
      denied();
    let used = false;
    for (let i = 0; i < g.uses; i++) {
      try {
        mkdirSync(join(uses, digest([scope, space, args.tool, g.version, i])), {
          mode: 0o700,
        });
        used = true;
        break;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
    }
    if (!used) denied();
    const p = peer,
      id = randomBytes(16).toString('hex');
    const result = await new Promise((resolve, reject) => {
      waiting = {
        id,
        resolve,
        reject,
        timer: setTimeout(() => {
          invalidate(p);
          p.ws.terminate();
        }, 48000),
      };
      p.ws.send(
        JSON.stringify({
          type: 'call',
          id,
          name: args.tool,
          arguments: args.arguments,
        }),
        (e) => {
          if (e) {
            invalidate(p);
            p.ws.terminate();
          }
        },
      );
    });
    const after = permitted(scope, args.tool);
    if (peer !== p || !after || digest(after) !== digest(g))
      throw Error('outcome_unknown');
    return result;
  }
  return {
    control,
    invoke,
    close() {
      for (const c of wss.clients) c.terminate();
      wss.close();
    },
  };
}
