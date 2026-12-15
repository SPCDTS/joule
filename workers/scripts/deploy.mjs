import { readFile, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { ensureCloudflareClient } from './cloudflare-client.mjs';
import { parse } from 'jsonc-parser';
import { stagingBuild, verifyLayerfs } from './staging-layerfs.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// 部署档案只携带环境身份；绑定、迁移、构建规则仍只有 wrangler.jsonc 一份来源。
export function deploymentConfig(base, profile, env = {}) {
  if (!object(base) || !object(profile) || Object.keys(profile).some(key => !['name', 'routes', 'r2_buckets', 'services', 'vars', 'tail_consumers'].includes(key))) {
    throw new Error('部署档案仅允许 name、routes、r2_buckets、services、vars、tail_consumers');
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(profile.name ?? '') || !object(profile.vars)) throw new Error('请配置 Worker 名称及 vars');
  const origin = new URL(profile.vars.PUBLIC_ORIGIN);
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash
    || /(^|\.)(example\.(com|org|net)|invalid|test|localhost)$/.test(origin.hostname)) throw new Error('PUBLIC_ORIGIN 必须是本次部署的真实 HTTPS 来源');
  if (!Array.isArray(profile.r2_buckets) || profile.r2_buckets.length !== 1 || profile.r2_buckets[0]?.binding !== 'ASSETS'
    || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(profile.r2_buckets[0]?.bucket_name ?? '')) throw new Error('请配置 ASSETS 的 R2 桶');
  if (profile.services !== undefined && (!Array.isArray(profile.services) || profile.services.some(item => !object(item) || !/^[A-Z][A-Z0-9_]*$/.test(item.binding ?? '') || !/^[a-z0-9][a-z0-9-]*$/.test(item.service ?? '')))) {
    throw new Error('services 格式无效');
  }
  if (profile.routes !== undefined && (!Array.isArray(profile.routes) || profile.routes.some(route => !object(route) || typeof route.pattern !== 'string'))) throw new Error('routes 格式无效');
  if (profile.tail_consumers !== undefined && (!Array.isArray(profile.tail_consumers) || profile.tail_consumers.some(item => !object(item) || !/^[a-z0-9][a-z0-9-]*$/.test(item.service ?? '')))) {
    throw new Error('tail_consumers 格式无效');
  }
  const vars = { ...base.vars, ...profile.vars };
  const domain = (vars.MAIL_DOMAIN || env.MAIL_DOMAIN || '').trim().toLowerCase();
  const zone = (vars.MAIL_ZONE_ID || env.MAIL_ZONE_ID || '').trim();
  if (domain || zone) {
    if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain) || !/^[a-f0-9]{32}$/.test(zone))
      throw new Error('启用邮箱需要有效的 MAIL_DOMAIN 与 MAIL_ZONE_ID');
    Object.assign(vars, { MAIL_DOMAIN: domain, MAIL_ZONE_ID: zone, MAIL_WORKER: profile.name });
  }
  const config = { ...base, ...profile, vars, ...(domain ? { send_email: [{ name: 'MAILER' }] } : {}) };
  if (profile.name === 'joule-staging') {
    config.containers = structuredClone(base.containers);
    const image = config.containers?.find(c => c.class_name === 'SandboxDO')?.images?.sandbox_layerfs;
    if (!image?.dockerfile) throw Error('测试环境缺少 LayerFS 构建入口');
    image.build_vars = { ...stagingBuild };
    if (env.STAGING_LAYERFS_DIGEST !== undefined) {
      if (!/^[0-9a-f]{64}$/.test(env.STAGING_LAYERFS_DIGEST)) throw Error('缺少有效的 LayerFS 预构建摘要');
      image.build_vars.LAYERFS_BINARIES = 'prebuilt';
    }
  }
  return config;
}

// 测试实例只允许连接专用存储服务，禁止回退到正式实例的凭据。
export function stagingLayerfsSecrets(config, env) {
  const services = config.services;
  if (!Array.isArray(services) || services.length !== 1 || services[0]?.binding !== 'LAYERFS_STORE'
      || services[0].service !== 'joule-staging-layerfs-store') {
    throw Error('测试环境必须绑定独立的 LayerFS 服务');
  }
  const token = env.STAGING_LAYERFS_STORE_TOKEN?.trim(), key = env.STAGING_LAYERFS_SIGNING_KEY?.trim();
  if (!token || !key || token === key) throw Error('请配置两项不同的测试环境 LayerFS 密钥');
  return { LAYERFS_STORE_TOKEN: token, LAYERFS_SIGNING_KEY: key };
}

export async function prepareDeployment(profilePath, registerClient = false, env = process.env) {
  const source = await readFile(resolve(root, 'wrangler.jsonc'), 'utf8');
  const errors = [];
  const base = parse(source, errors, { allowTrailingComma: true });
  if (errors.length) throw new Error('wrangler.jsonc 无效');
  const profile = JSON.parse(await readFile(resolve(root, profilePath), 'utf8'));
  const config = deploymentConfig(base, profile, env);
  if (config.name === 'joule-staging' && env.STAGING_LAYERFS_DIGEST !== undefined) {
    await verifyLayerfs(resolve(root, 'sandbox/layerfs-prebuilt'), env.STAGING_LAYERFS_DIGEST);
  }
  if (registerClient) config.vars.DEVICE_CLOUDFLARE_OAUTH_CLIENT_ID = await ensureCloudflareClient(config.vars, env);
  const path = resolve(root, 'wrangler.deploy.json');
  await writeFile(path, JSON.stringify(config, null, 2) + '\n', 'utf8');
  return path;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [profile, ...args] = process.argv.slice(2);
    if (!profile || profile.startsWith('-')) throw new Error('用法：npm run deploy -- deployments/<档案>.json；不会自动选择生产环境');
    const prepareOnly = args.includes('--prepare-only') || args.includes('--prepare-for-deploy');
    if (prepareOnly && args.length !== 1) throw new Error('准备配置选项不能与部署参数混用');
    const offline = args.some(arg => ['--prepare-only','--dry-run','--dry-run=true','--dryRun','--help','-h'].includes(arg));
    const path = await prepareDeployment(profile, !offline);
    if (prepareOnly) {
      console.log('已生成部署配置：' + path);
    } else {
      const result = spawnSync(process.execPath, [resolve(root, 'node_modules/wrangler/bin/wrangler.js'), 'deploy', '--config', path, ...args], { cwd: root, stdio: 'inherit' });
      if (result.error) throw result.error;
      process.exitCode = result.status ?? 1;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : '部署配置失败');
    process.exitCode = 1;
  }
}
