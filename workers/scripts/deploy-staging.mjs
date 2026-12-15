// 专用测试环境入口。先检查配置，再创建 R2 桶并发布同一个提交及其密钥。
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { prepareDeployment, stagingLayerfsSecrets } from './deploy.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
process.chdir(root);
const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token, STAGING_ADMIN_TOKEN: admin,
  STAGING_DEEPSEEK_API_KEY: modelKey, JOULE_E2E_COMMIT: commit } = process.env;
if (!/^[a-f0-9]{32}$/.test(account ?? '') || !token || !admin || !/^[a-f0-9]{40}$/.test(commit ?? '')) {
  throw Error('请配置测试环境 Cloudflare 账户、API 令牌、管理口令和完整提交号');
}

const { STAGING_LAYERFS_DIGEST } = process.env;
const configPath = await prepareDeployment('deployments/staging.json', false, { STAGING_LAYERFS_DIGEST });
const config = JSON.parse(await readFile(configPath, 'utf8'));
const bucket = config.r2_buckets[0].bucket_name;
if (config.r2_buckets.length !== 1 || config.name !== 'joule-staging' || bucket !== 'joule-staging-assets'
    || config.vars.PUBLIC_ORIGIN !== 'https://joule-staging.spcdts.dev'
    || config.routes?.length !== 1 || config.routes[0].pattern !== new URL(config.vars.PUBLIC_ORIGIN).hostname
    || !config.routes[0].custom_domain || config.tail_consumers?.length || config.send_email) {
  throw Error('配置指向测试环境之外的资源');
}

const layerfs = stagingLayerfsSecrets(config, process.env);
const endpoint = 'https://api.cloudflare.com/client/v4/accounts/' + account + '/r2/buckets';
const options = { headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, redirect: 'error' };
const lookup = await fetch(endpoint + '/' + bucket, { ...options, signal: AbortSignal.timeout(15_000) });
if (lookup.status === 404) {
  const created = await fetch(endpoint, { ...options, method: 'POST', body: JSON.stringify({ name: bucket }), signal: AbortSignal.timeout(15_000) });
  if (!created.ok || !(await created.json()).success) throw Error('创建测试 R2 桶失败，HTTP ' + created.status);
} else if (!lookup.ok || (await lookup.json()).result?.name !== bucket) {
  throw Error('读取测试 R2 桶失败，HTTP ' + lookup.status);
}

const temp = await mkdtemp(join(tmpdir(), 'joule-staging-'));
try {
  const path = join(temp, 'bindings.json');
  await writeFile(path, JSON.stringify({ ADMIN_TOKEN: admin, ...layerfs, ...(modelKey ? { DEEPSEEK_API_KEY: modelKey } : {}) }), { mode: 0o600 });
  const result = spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'deploy', '--config', configPath,
    '--var', 'JOULE_COMMIT:' + commit, '--secrets-file', path], { stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  await rm(temp, { recursive: true, force: true });
}
