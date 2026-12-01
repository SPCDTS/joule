import { accessSync, constants, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PairingSlots, pairingCaddy, startPairedRelays } from '../src/cua-pairing.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { directorySocket } from '../src/directory-socket.mjs';
import { startAndroidDriver } from '../android/directory-host.mjs';
import { registration, serveConnection } from '../src/cua-reverse-bridge.ts';

if (process.argv[2] === '--print-pair-caddy') {
  console.log(pairingCaddy(process.argv[3] ?? '',process.env.CUA_PAIR_CAPACITY));
  process.exit(0);
}
const {endpoint,token,socketPath} = registration(process.env);
const readyFile = process.env.RUNTIME_DIRECTORY && join(process.env.RUNTIME_DIRECTORY,'connected');
const controller = new AbortController();
let pairing: PairingSlots | undefined;
if (process.env.CUA_PAIR_RELAY_URL) {
  try {
    for (const binary of ['/usr/local/bin/cua','/usr/local/bin/cua-relay']) accessSync(binary,constants.X_OK);
    pairing = new PairingSlots('/var/lib/cs-agent-cua-pairing',process.env.CUA_PAIR_RELAY_URL,process.env.CUA_PAIR_CAPACITY);
    startPairedRelays(pairing,socketPath,controller.signal);
  } catch {
    pairing = undefined;
    console.error('Cua 管理台配对未启用，请核对本机组件、Relay 地址和状态目录。');
  }
}
const stop = () => controller.abort();
process.once('SIGTERM',stop);
process.once('SIGINT',stop);

async function run() {
  // Optional software-only local driver. Desktop registration has no dependency on Android.
  let android;
  if (process.env.CUA_ANDROID_CONFIG) {
    try { android = await startAndroidDriver(process.env.CUA_ANDROID_CONFIG, controller.signal); }
    catch (err) {
      const reason = err instanceof Error ? (err as NodeJS.ErrnoException).code || err.message : 'unknown';
      console.error('Android driver unavailable (' + reason + '); desktop directory remains active.');
    }
  }
  let retryMs = 1000;
  while (!controller.signal.aborted) {
    const socket = directorySocket(endpoint,token);
    const shutdown = serveConnection(socket,socketPath,pairing,android);
    let openedAt = 0;
    await new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(handshake);
        if (readyFile) rmSync(readyFile,{force:true});
        controller.signal.removeEventListener('abort',finish);
        socket.removeEventListener('error',finish);
        socket.removeEventListener('close',finish);
        if (socket.readyState < WebSocket.CLOSING) socket.terminate();
        resolve();
      };
      // 握手失败可能只产生 error；超时、退出和已建立连接断开都走同一条清理路径。
      const handshake = setTimeout(finish,10_000);
      socket.addEventListener('open',() => {
        clearTimeout(handshake);
        openedAt = Date.now();
        if (readyFile) writeFileSync(readyFile,String(process.pid),{mode:0o600});
      },{once:true});
      socket.addEventListener('close',finish,{once:true});
      socket.addEventListener('error',finish,{once:true});
      controller.signal.addEventListener('abort',finish,{once:true});
    });
    await shutdown();
    if (controller.signal.aborted) return;
    if (openedAt && Date.now() - openedAt >= 30_000) retryMs = 1000;
    await delay(Math.floor(retryMs * (0.8 + Math.random() * 0.2)),undefined,{signal:controller.signal}).catch(() => {});
    retryMs = Math.min(30_000,retryMs * 2);
  }
}
void run().catch(() => { console.error('Cua 目录桥运行失败。'); process.exitCode = 1; });
