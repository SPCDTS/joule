import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'jsonc-parser';
import { unstable_dev } from 'wrangler';
import { createSandboxRuntime, resolveInside } from '../sandbox/runtime.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
process.chdir(root);

const runId = randomUUID();
const configPath = '.wrangler-e2e-' + runId + '.json';
const endpointPath = '.wrangler-e2e-' + runId + '-endpoint.mjs';
const sandboxBase = realpathSync(mkdtempSync(path.join(tmpdir(), 'joule-e2e-sbx-')));
const shell = process.platform === 'win32'
  ? path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'usr', 'bin', 'bash.exe')
  : '/bin/bash';
const instances = new Map();

function getSandboxInstance(instanceId) {
  const safeId = String(instanceId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) throw new Error('invalid_request');
  let entry = instances.get(safeId);
  if (!entry) {
    const dir = path.join(sandboxBase, safeId);
    const workspaceRoot = path.join(dir, 'workspace');
    const exportOutRoot = path.join(dir, 'out');
    const stateRoot = path.join(dir, 'skill-state');
    const skillOutRoot = path.join(dir, 'skill-out');
    for (const d of [dir, workspaceRoot, exportOutRoot, stateRoot, skillOutRoot]) mkdirSync(d, { recursive: true });
    const runtime = createSandboxRuntime({
      workspaceRoot,
      exportOutRoot,
      stateRoot,
      skillOutRoot,
      shell,
      env: process.platform === 'win32' ? { PATH: '/usr/bin:/bin' } : {},
    });
    entry = { workspaceRoot, exportOutRoot, runtime };
    instances.set(safeId, entry);
  }
  return entry;
}

function rewriteVirtualCommand(command, entry) {
  return String(command)
    .replace(/(?<=^|[\s"'=])\/out(?=\/|\s|["']|$)/g, entry.exportOutRoot)
    .replace(/(?<=^|[\s"'=])\/workspace(?=\/|\s|["']|$)/g, entry.workspaceRoot);
}

async function resolveVirtualPath(rawPath, scope, entry) {
  const clean = String(rawPath || '');
  if (scope === 'out' || clean === '/out' || clean.startsWith('/out/')) {
    const rel = clean.startsWith('/out/') ? clean.slice(5) : clean === '/out' ? '' : clean.replace(/^\/+/, '');
    return resolveInside(entry.exportOutRoot, path.join(entry.exportOutRoot, rel));
  }
  const rel = clean.startsWith('/workspace/') ? clean.slice(11) : clean === '/workspace' ? '' : clean.replace(/^\/+/, '');
  return resolveInside(entry.workspaceRoot, path.join(entry.workspaceRoot, rel));
}

let onebotSocket;
let onebotMessageSeq = 5000;

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

const harnessServer = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/sandbox') {
      const body = await readJsonBody(req);
      const entry = getSandboxInstance(body.instanceId);
      let result;
      if (body.action === 'exec') {
        const cwd = body.cwd ? await resolveVirtualPath(body.cwd, 'workspace', entry) : entry.workspaceRoot;
        result = await entry.runtime.exec({
          command: rewriteVirtualCommand(body.command, entry),
          cwd,
          timeoutMs: body.timeoutMs ?? 30_000,
        });
      } else if (body.action === 'readBytes') {
        const resolved = await resolveVirtualPath(body.path, body.scope === 'out' ? 'out' : 'workspace', entry);
        const bytes = await readFile(resolved);
        result = { base64: bytes.toString('base64') };
      } else if (body.action === 'writeBytes') {
        const resolved = await resolveVirtualPath(body.path, 'workspace', entry);
        const bytes = Buffer.from(String(body.base64 || ''), 'base64');
        await mkdir(path.dirname(resolved), { recursive: true });
        await writeFile(resolved, bytes);
        result = { bytes: bytes.byteLength };
      } else if (body.action === 'clearOut') {
        await entry.runtime.clearOut();
        result = { cleared: true };
      } else {
        throw new Error('invalid_request');
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, result }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/onebot-inbound') {
      if (!onebotSocket || onebotSocket.readyState !== WebSocket.OPEN) {
        res.writeHead(503, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: false, error: 'bridge_disconnected' }));
        return;
      }
      const body = await readJsonBody(req);
      const messageId = ++onebotMessageSeq;
      const groupId = body.groupId ? Number(body.groupId) : undefined;
      const userId = Number(body.userId ?? 10000001);
      const text = String(body.text ?? '');
      const segments = body.mention
        ? [{ type: 'at', data: { qq: '10000000' } }, { type: 'text', data: { text } }]
        : [{ type: 'text', data: { text } }];
      onebotSocket.send(JSON.stringify({
        post_type: 'message',
        message_type: groupId ? 'group' : 'private',
        self_id: 10000000,
        user_id: userId,
        ...(groupId ? { group_id: groupId } : {}),
        message_id: messageId,
        time: Math.floor(Date.now() / 1000),
        sender: { nickname: body.nickname ?? ('成员' + userId) },
        message: segments,
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, messageId }));
      return;
    }
    res.writeHead(404).end();
  } catch (error) {
    const codeMap = { ENOENT: 'not_found', EISDIR: 'is_directory', ENOTDIR: 'not_a_directory', EACCES: 'permission_denied', EPERM: 'permission_denied' };
    const message = (error && typeof error === 'object' && 'code' in error && codeMap[error.code]) || (error instanceof Error ? error.message : 'sandbox_error');
    res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: false, error: message }));
  }
});

const token = randomBytes(32).toString('hex');
const napcatToken = randomBytes(24).toString('hex');
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const config = parse(await readFile('wrangler.test.jsonc', 'utf8'));

let worker;
try {
  harnessServer.listen(0, '127.0.0.1');
  await once(harnessServer, 'listening');
  const harnessUrl = 'http://127.0.0.1:' + harnessServer.address().port;

  await writeFile(endpointPath, `export const LOCAL_SANDBOX_ENDPOINT = ${JSON.stringify(harnessUrl)};\n`, { flag: 'wx' });
  config.alias = {
    './providers/faux': './test/fixtures/models-faux.ts',
    './native': './test/fixtures/sandbox-local-native.ts',
    './layerfs-gateway': './test/fixtures/sandbox-local-layerfs.ts',
    '../sandbox/layerfs-gateway': './test/fixtures/sandbox-local-layerfs.ts',
    './sandbox/layerfs-gateway': './test/fixtures/sandbox-local-layerfs.ts',
    './sandbox-local-endpoint': './' + endpointPath,
  };
  config.triggers = { crons: [] };
  config.vars = {
    PUBLIC_ORIGIN: 'https://local.joule.test',
    MODEL_PROVIDER: 'faux',
    MODEL_ID: 'test',
    JOULE_COMMIT: commit,
    MEMORY_EXTRACT_NAMESPACES: '',
    QQ_GROUP_MENTIONS: true,
  };
  delete config.send_email;
  await writeFile(configPath, JSON.stringify(config), { flag: 'wx' });

  worker = await unstable_dev('src/index.ts', {
    config: configPath,
    envFiles: ['/dev/null'],
    logLevel: 'error',
    local: true,
    persist: false,
    ip: '127.0.0.1',
    port: 0,
    inspectorPort: 0,
    vars: {
      ADMIN_TOKEN: token,
      OAUTH_STORE_KEY: randomBytes(32).toString('hex'),
      NAPCAT_TOKEN: napcatToken,
      QQ_OWNER: '10000001',
      QQ_ALLOW_USERS: '10000003',
      QQ_ALLOW_GROUPS: '200000001',
      LAYERFS_STORE_TOKEN: randomBytes(16).toString('hex'),
      LAYERFS_SIGNING_KEY: randomBytes(32).toString('hex'),
    },
    experimental: { watch: false, disableDevRegistry: true, enableContainers: false },
  });

  onebotSocket = new WebSocket('ws://127.0.0.1:' + worker.port + '/onebot?access_token=' + encodeURIComponent(napcatToken));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('等待本地 OneBot WebSocket 握手超时')), 10_000);
    onebotSocket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    onebotSocket.addEventListener('error', err => { clearTimeout(timer); reject(err); }, { once: true });
  });
  let outboundReceiptSeq = 90000000;
  onebotSocket.addEventListener('message', event => {
    try {
      const frame = JSON.parse(String(event.data));
      if (!frame || typeof frame !== 'object' || !frame.echo) return;
      if (frame.action === 'get_group_info') {
        onebotSocket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { group_name: '演示群' }, echo: frame.echo }));
      } else if (frame.action === 'get_login_info') {
        onebotSocket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 10000000, nickname: 'Joule' }, echo: frame.echo }));
      } else if (frame.action === 'send_group_msg' || frame.action === 'send_private_msg') {
        onebotSocket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: ++outboundReceiptSeq }, echo: frame.echo }));
      }
    } catch {}
  });

  const e2eDir = fileURLToPath(new URL('../../e2e', import.meta.url));
  const e2eBin = path.join(e2eDir, 'node_modules', 'e2e', 'dist', 'cli', 'bin.js');
  const child = spawn(process.execPath, [e2eBin, 'run', ...process.argv.slice(2)], {
    cwd: e2eDir,
    stdio: 'inherit',
    env: {
      ...process.env,
      JOULE_E2E_ENV: 'local',
      JOULE_E2E_LOCAL_ORIGIN: 'http://127.0.0.1:' + worker.port,
      JOULE_E2E_HARNESS_URL: harnessUrl,
      STAGING_ADMIN_TOKEN: token,
      JOULE_E2E_COMMIT: commit,
    },
  });
  process.exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => resolve(code ?? 1));
  });
} finally {
  try { onebotSocket?.close(); } catch {}
  try { await worker?.stop(); } catch {}
  try { harnessServer.closeAllConnections(); harnessServer.close(); } catch {}
  await Promise.allSettled([
    rm(configPath, { force: true }),
    rm(endpointPath, { force: true }),
    rm(sandboxBase, { recursive: true, force: true }),
  ]);
}
