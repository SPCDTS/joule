// Tests the shipped matcher with real Caddy. No config writes to the installed instance.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import assert from 'node:assert/strict';
const dir = mkdtempSync(join(tmpdir(), 'android-caddy-')),
  hosts = [];
const listen = async (text) => {
  const h = createServer((q, r) => r.end(text));
  hosts.push(h);
  h.listen(0, '127.0.0.1');
  await once(h, 'listening');
  return h.address().port;
};
let proc;
try {
  const phone = await listen('android'),
    legacy = await listen('legacy'),
    publicPort = await listen('-');
  await new Promise((ok) => hosts.pop().close(ok));
  const matcher = readFileSync(
    new URL('./Caddyfile.inc', import.meta.url),
    'utf8',
  ).replace('127.0.0.1:18876', '127.0.0.1:' + phone);
  const join = readFileSync(
    new URL('../cua/Caddyfile', import.meta.url),
    'utf8',
  )
    .split('(join) {')[1]
    .split('\n}\n')[0];
  const config = [
    '{',
    'admin off',
    'auto_https off',
    '}',
    '(join) {' + join,
    '}',
    'http://127.0.0.1:' + publicPort + ' {',
    matcher,
    'import join desktop ' + legacy,
    'handle {',
    'respond 404',
    '}',
    '}',
  ].join('\n');
  writeFileSync(dir + '/Caddyfile', config);
  proc = spawn(
    process.env.CADDY_BIN || 'caddy',
    ['run', '--config', dir + '/Caddyfile', '--adapter', 'caddyfile'],
    {
      env: { ...process.env, XDG_CONFIG_HOME: dir, XDG_DATA_HOME: dir },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  let logs = '';
  proc.stderr.on('data', (b) => (logs += b));
  const origin = 'http://127.0.0.1:' + publicPort;
  for (let i = 0; i < 80; i++) {
    if (proc.exitCode !== null) throw Error('Caddy startup failed: ' + logs);
    try {
      await fetch(origin);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  // Real HTTP parser, matcher and reverse proxy; native WebSocket handshake is covered by runner tests.
  const { request } = await import('node:http');
  const check = (headers, url = '/relay/v1/connect') =>
    new Promise((ok, no) => {
      const q = request(
        origin + url,
        { headers: { Upgrade: 'websocket', ...headers } },
        (r) => {
          let s = '';
          r.on('data', (b) => (s += b));
          r.on('end', () => ok([r.statusCode, s]));
        },
      );
      q.on('error', no);
      q.end();
    });
  assert.deepEqual(
    await check({ 'Sec-WebSocket-Protocol': 'joule-android-v1' }),
    [200, 'android'],
  );
  assert.deepEqual(await check({ 'X-Cua-Machine-Id': 'desktop' }), [
    200,
    'legacy',
  ]);
  assert.equal(
    (
      await check({
        'X-Cua-Machine-Id': 'desktop',
        'Sec-WebSocket-Protocol': 'joule-android-v1',
      })
    )[0],
    400,
  );
  assert.equal((await check({}))[0], 404);
  assert.equal(
    (
      await check(
        { 'Sec-WebSocket-Protocol': 'joule-android-v1' },
        '/android/connect',
      )
    )[0],
    404,
  );
  console.log(
    'Caddy shared path: Android/legacy isolated, ambiguous and wrong paths denied',
  );
} finally {
  proc?.kill();
  for (const h of hosts) h.close();
  rmSync(dir, { recursive: true, force: true });
}
