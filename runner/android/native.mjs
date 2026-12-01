import {reviewedCapability} from './online.mjs';
import {consume} from './online-claim.mjs';
import {
  statSync,
} from 'node:fs';
import {reviewContract} from './review-contract.mjs';
import { registry } from './registry.mjs';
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
export const toolSignature = tool => digest(reviewContract(tool));
export const signed = (space, nonce) =>
  Buffer.from(['JOULE-ANDROID/1', space, nonce].join('\n'));
const hex = /^[a-f0-9]{64}$/;
export function android({ http, state, review, space: legacySpace, maxDevices = 1, relay }) {
  const dir = statSync(state);
  if (!dir.isDirectory() || dir.mode & 0o077) throw Error('bad configuration');
  const directory = registry(state, legacySpace, maxDevices);
  const peers = new Map();
  const preAuth = new Set();
  const maxPreAuth = Math.max(4, maxDevices + 3);
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 8 * 1024 * 1024,
    perMessageDeflate: false,
    handleProtocols: (s) =>
      s.size === 1 && s.has(protocol) ? protocol : false,
  });
  function invalidate(p) {
    if (peers.get(p.space) !== p) return;
    peers.delete(p.space);
    if (p.waiting) {
      const w = p.waiting;
      p.waiting = undefined;
      clearTimeout(w.timer);
      w.reject(Error('outcome_unknown'));
    }
  }
  http.on('upgrade', (req, s, h) => {
    // A selector is not proof of identity. A legacy client without the header may only use its old alias.
    let space;
    try {
      space = req.headers['x-joule-android-space'] ?? directory.legacy();
      if (typeof space !== 'string' || !directory.get(space)) return s.destroy();
    } catch { return s.destroy(); }
    if (
      req.url !== path ||
      req.headers['sec-websocket-protocol'] !== protocol ||
      req.headers['x-cua-machine-id'] ||
      req.headers.origin ||
      preAuth.size >= maxPreAuth
    )
      return s.destroy();
    wss.handleUpgrade(req, s, h, (ws) => {
      preAuth.add(ws);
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
        preAuth.delete(ws);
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
            const b = directory.get(space);
            if (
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
              if (!obj(t) || typeof t.name !== 'string' || !/^android_[a-zA-Z0-9_]{1,110}$/.test(t.name) || !obj(t.inputSchema)) {
                continue;
              }
              if (tools.has(t.name)) denied();
              tools.set(t.name, t);
            }
            if (!tools.size) denied();
            const prev = peers.get(space);
            if (prev) {
              invalidate(prev);
              prev.ws.terminate();
            } else if (peers.size >= maxDevices) {
              denied();
            }
            preAuth.delete(ws);
            p = { ws, tools, space, binding: digest(b) };
            peers.set(space, p);
            clearTimeout(timer);
            ws.send(JSON.stringify({ type: 'ready' }));
            return;
          }
          if (
            peers.get(space) !== p ||
            !p.waiting ||
            m.id !== p.waiting.id ||
            m.type !== 'reply'
          )
            denied();
          const w = p.waiting;
          p.waiting = undefined;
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
  // One coherent local read per authorization point, never reuse it across the remote await.
  const view = () => ({ bindings: directory.snapshot() });
  function permitted(scope, peer, name, current, online,operation) {
    if (!peer || peers.get(peer.space)!==peer) return;
    const b=current.bindings.get(peer.space);
    if (!b || digest(b)!==peer.binding) return;
    const space=peer.space;
    const t = peer.tools.get(name),
      r = Object.hasOwn(review, name) && review[name];
    if (
      !t ||
      !r ||
      !['read', 'interaction', 'sensitive'].includes(r.tier) ||
      toolSignature(t) !== r.signature
    )
      return;
    // Production accepts authorization only on the authenticated Worker reverse channel; a
    // model's tool arguments, a claimed device ID or an old VPS file do not confer authority.
    const cap=reviewedCapability(name,r.tier);
    if(!cap || online?.version!==1 || online.scope!==scope || online.op!==operation) return;
    if(operation==='list_spaces')return online.spaces==='bound' || (Array.isArray(online.spaces)&&online.spaces.includes(space)) ? {directory:true} : undefined;
    if(online.space!==space || !Array.isArray(online.caps) || !online.caps.includes(cap))return;
    return {cap};
  }
  async function invoke(scope, name, args, online) {
    if (typeof scope!=='string' || !hex.test(scope) || !obj(args)) denied();
    const space=args.space, peer=peers.get(space), current=view();
    if (name === 'list_devices' || name === 'list_tools') {
      if (name === 'list_tools'
          ? typeof space!=='string' || !/^android:[a-z0-9-]{1,48}$/.test(space) || Object.keys(args).length!==1
          : Object.keys(args).length) denied();
      const value = name==='list_devices'
        ? { devices: [...peers.values()].filter(p=>[...p.tools.keys()].some(n=>permitted(scope,p,n,current,online,'list_spaces')))
              .map(p=>({space:p.space,online:true})).sort((a,b)=>a.space.localeCompare(b.space)) }
        : { tools: peer ? [...peer.tools.values()].filter(t=>permitted(scope,peer,t.name,current,online,'list_tools')) : [] };
      return {
        content: [{ type: 'text', text: JSON.stringify(value) }],
        structuredContent: value,
      };
    }
    if (name !== 'call_tool' || typeof args.tool !== 'string' || !obj(args.arguments) || Object.keys(args).length !== 3) {
      throw Object.assign(Error('invalid_params'), { code: 'invalid_params' });
    }
    if (!peer) denied();
    const g = permitted(scope, peer, args.tool, current, online, 'call_tool');
    if (!g || !g.cap || peer.waiting) denied();
    const schema = peer.tools.get(args.tool).inputSchema;
    if (Object.keys(args.arguments).some(k => !Object.hasOwn(schema.properties ?? {}, k)) || !Check(schema, args.arguments)) {
      throw Object.assign(Error('invalid_params'), { code: 'invalid_params' });
    }
    if(online.tool!==args.tool || online.argsDigest!==digest(args.arguments) || (g.cap==='sensitive' && online.reviewed!==true)) denied();
    consume(state,online);
    const p = peer,
      id = randomBytes(16).toString('hex');
    const result = await new Promise((resolve, reject) => {
      p.waiting = {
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
    const after = permitted(scope, peer, args.tool,view(),online,'call_tool');
    if (peers.get(space) !== p || !after || digest(after) !== digest(g))
      throw Error('outcome_unknown');
    return result;
  }
  return {
    cards: () => [...directory.snapshot().keys()].sort().map(id=>({id,name:id,os:'android',status:peers.has(id)?'ready':'offline'})),
    control: p=>directory.control(p,relay),
    invoke,
    close() {
      for (const c of wss.clients) c.terminate();
      wss.close();
    },
  };
}
