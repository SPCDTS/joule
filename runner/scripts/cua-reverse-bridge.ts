import { accessSync, constants, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { logRunner } from '../src/config.ts';
import { PairingSlots, pairingCaddy, registration, serveConnection, startPairedRelays } from '../src/cua-bridge.ts';

if (process.argv[2] === '--print-pair-caddy') { console.log(pairingCaddy(process.argv[3] ?? '', process.env.CUA_PAIR_CAPACITY)); process.exit(0); }
const { endpoint, token, socketPath } = registration(process.env), readyFile = process.env.RUNTIME_DIRECTORY && join(process.env.RUNTIME_DIRECTORY, 'connected'), controller = new AbortController();
let pairing: PairingSlots | undefined;
if (process.env.CUA_PAIR_RELAY_URL) {
  try {
    for (const b of ['/usr/local/bin/cua', '/usr/local/bin/cua-relay']) accessSync(b, constants.X_OK);
    pairing = new PairingSlots('/var/lib/cs-agent-cua-pairing', process.env.CUA_PAIR_RELAY_URL, process.env.CUA_PAIR_CAPACITY);
    startPairedRelays(pairing, socketPath, controller.signal);
  } catch (e) { pairing = undefined; logRunner({ level: 'warn', event: 'cua_bridge_pairing_disabled', code: e instanceof Error ? e.message : 'pairing_init_failed' }); console.error('Cua 管理台配对未启用，请核对本机组件、Relay 地址和状态目录。'); }
}
const stop = () => controller.abort(); process.once('SIGTERM', stop); process.once('SIGINT', stop);

async function run() {
  const Socket = WebSocket as typeof import('undici-types').WebSocket;
  for (let retryMs = 1000; !controller.signal.aborted; retryMs = Math.min(30_000, retryMs * 2)) {
    const socket = new Socket(endpoint, { headers: { Authorization: 'Bearer ' + token } }), shutdown = serveConnection(socket as unknown as WebSocket, socketPath, pairing);
    let openedAt = 0, disconnectCode: string | null = null;
    await new Promise<void>(resolve => {
      const finish = (reason?: string) => {
        clearTimeout(handshake); if (readyFile) rmSync(readyFile, { force: true });
        controller.signal.removeEventListener('abort', onAbort); socket.removeEventListener('error', onError); socket.removeEventListener('close', onClose);
        if (reason) disconnectCode ??= reason; if (socket.readyState < WebSocket.CLOSING) socket.close(); resolve();
      };
      const onAbort = () => finish('aborted'), onError = () => finish('ws_error'), onClose = () => finish('ws_closed'), handshake = setTimeout(() => finish('handshake_timeout'), 10_000);
      socket.addEventListener('open', () => { clearTimeout(handshake); openedAt = Date.now(); logRunner({ level: 'info', event: 'cua_bridge_connected' }); if (readyFile) writeFileSync(readyFile, String(process.pid), { mode: 0o600 }); }, { once: true });
      socket.addEventListener('close', onClose, { once: true }); socket.addEventListener('error', onError, { once: true }); controller.signal.addEventListener('abort', onAbort, { once: true });
    });
    await shutdown(); if (controller.signal.aborted) return;
    const errorCode = disconnectCode ?? 'ws_disconnected'; logRunner({ level: 'warn', event: 'cua_bridge_disconnected', code: errorCode });
    if (openedAt && Date.now() - openedAt >= 30_000) retryMs = 1000;
    const waitMs = Math.floor(retryMs * (0.8 + Math.random() * 0.2)); logRunner({ level: 'info', event: 'cua_bridge_reconnecting', code: errorCode, detail: { delayMs: waitMs } });
    await delay(waitMs, undefined, { signal: controller.signal }).catch(() => {});
  }
}
void run().catch(e => { logRunner({ level: 'error', event: 'cua_bridge_fatal', code: e instanceof Error ? e.message : 'cua_bridge_failed' }); console.error('Cua 目录桥运行失败。'); process.exitCode = 1; });
