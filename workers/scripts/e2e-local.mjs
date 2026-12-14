// 仅本地启动测试 Worker。线上部署始终打包正常的模型 provider。
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parse } from 'jsonc-parser';
import { unstable_dev } from 'wrangler';

const root = fileURLToPath(new URL('../', import.meta.url));
process.chdir(root);
const config = parse(await readFile('wrangler.test.jsonc', 'utf8'));
const path = '.wrangler-e2e-' + randomUUID() + '.json';
const token = randomBytes(32).toString('hex');
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
config.alias = { './providers/faux': './test/fixtures/models-faux.ts' };
config.triggers = { crons: [] };
config.vars = { PUBLIC_ORIGIN: 'https://local.joule.test', MODEL_PROVIDER: 'faux', MODEL_ID: 'test', JOULE_COMMIT: commit, MEMORY_EXTRACT_NAMESPACES: '' };
delete config.send_email;
let worker;
try {
  await writeFile(path, JSON.stringify(config), { flag: 'wx' });
  worker = await unstable_dev('src/index.ts', {
    config: path, envFiles: ['/dev/null'], logLevel: 'error', local: true, persist: false, ip: '127.0.0.1', port: 0, inspectorPort: 0,
    vars: { ADMIN_TOKEN: token, OAUTH_STORE_KEY: randomBytes(32).toString('hex') },
    experimental: { watch: false, disableDevRegistry: true, enableContainers: false },
  });
  const child = spawn('npm', ['--prefix', '../e2e', 'test'], { stdio: 'inherit', env: {
    ...process.env, JOULE_E2E_LOCAL_ORIGIN: 'http://127.0.0.1:' + worker.port,
    STAGING_ADMIN_TOKEN: token, JOULE_E2E_COMMIT: commit,
  } });
  process.exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => resolve(code ?? 1));
  });
} finally {
  try { await worker?.stop(); } finally { await rm(path, { force: true }); }
}
