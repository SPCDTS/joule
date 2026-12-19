import stagingProfile from '../workers/deployments/staging.json' with { type: 'json' };
import productionProfile from '../workers/deployments/production.json' with { type: 'json' };

const VALID_TIERS = new Set(['local', 'staging', 'prod']);
const READONLY_ALLOWED_MUTATIONS = new Set([
  'POST /admin/session',
  'DELETE /admin/session',
  'POST /admin/live/ticket',
]);
const RESERVED_HOST_RE = /(^|\.)(example\.(com|org|net)|invalid|test|localhost)$/i;

export function isAllowedReadOnlyRequest(method, urlOrPath, baseOrigin = 'https://joule.local') {
  const base = new URL(baseOrigin);
  const parsed = new URL(String(urlOrPath), base);
  if (parsed.origin !== base.origin) return false;
  const upper = String(method || 'GET').toUpperCase();
  if (upper === 'GET' || upper === 'HEAD') return true;
  return READONLY_ALLOWED_MUTATIONS.has(upper + ' ' + parsed.pathname);
}

export function assertAllowedE2ERequest(method, urlOrPath, options = {}) {
  const { readOnly = false, origin = 'https://joule.local' } = options;
  if (!readOnly) return;
  if (!isAllowedReadOnlyRequest(method, urlOrPath, origin)) {
    const pathname = new URL(String(urlOrPath), origin).pathname;
    throw new Error('生产只读验收禁止写请求: ' + String(method || 'GET').toUpperCase() + ' ' + pathname);
  }
}

function validateHttpsOrigin(rawOrigin) {
  let parsed;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    throw new Error('无效的 HTTPS 来源地址: ' + rawOrigin);
  }
  if (
    parsed.protocol !== 'https:'
    || parsed.username
    || parsed.password
    || parsed.pathname !== '/'
    || parsed.search
    || parsed.hash
    || parsed.hostname === '127.0.0.1'
    || RESERVED_HOST_RE.test(parsed.hostname)
  ) {
    throw new Error('线上验收来源必须是真实 HTTPS 根地址: ' + rawOrigin);
  }
  return parsed.origin;
}

export function resolveE2ETarget(env = process.env) {
  const rawTier = env.JOULE_E2E_ENV?.trim();
  const tier = rawTier || (env.JOULE_E2E_LOCAL_ORIGIN ? 'local' : 'staging');
  if (!VALID_TIERS.has(tier)) {
    throw new Error('无效的 E2E 环境标识 JOULE_E2E_ENV: ' + tier);
  }
  const commit = env.JOULE_E2E_COMMIT?.trim() ?? '';
  if (!/^[a-f0-9]{40}$/.test(commit)) {
    throw new Error('请指定要验证的完整提交号 JOULE_E2E_COMMIT');
  }
  if (tier === 'local') {
    const origin = env.JOULE_E2E_LOCAL_ORIGIN?.trim() ?? '';
    if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin)) {
      throw new Error('本地测试只接受 127.0.0.1 端口');
    }
    const adminToken = (env.JOULE_E2E_ADMIN_TOKEN || env.STAGING_ADMIN_TOKEN || '').trim();
    if (!adminToken) throw new Error('缺少本地测试管理口令');
    const localReadOnly = env.JOULE_E2E_READONLY === '1';
    return {
      tier,
      origin,
      commit,
      adminToken,
      hasAdminToken: true,
      readOnly: localReadOnly,
      workers: 1,
      tests: localReadOnly ? ['tests/prod-verify.e2e.ts'] : ['tests/joule.e2e.ts', 'tests/admin-console.e2e.ts'],
    };
  }
  if (tier === 'staging') {
    if (env.JOULE_E2E_LOCAL_ORIGIN) {
      throw new Error('staging 验收禁止传入本地回环地址 JOULE_E2E_LOCAL_ORIGIN');
    }
    const origin = validateHttpsOrigin(stagingProfile.vars.PUBLIC_ORIGIN);
    const adminToken = (env.JOULE_E2E_ADMIN_TOKEN || env.STAGING_ADMIN_TOKEN || '').trim();
    if (!adminToken) throw new Error('缺少测试环境管理口令 STAGING_ADMIN_TOKEN');
    return {
      tier,
      origin,
      commit,
      adminToken,
      hasAdminToken: true,
      readOnly: false,
      workers: 1,
      tests: ['tests/joule.e2e.ts', 'tests/staging.e2e.ts'],
    };
  }
  if (env.JOULE_E2E_LOCAL_ORIGIN) {
    throw new Error('prod 只读验收禁止传入本地回环地址 JOULE_E2E_LOCAL_ORIGIN');
  }
  const origin = validateHttpsOrigin((env.JOULE_E2E_PROD_ORIGIN || productionProfile.vars.PUBLIC_ORIGIN || '').trim());
  const adminToken = (env.PROD_ADMIN_TOKEN || env.JOULE_E2E_ADMIN_TOKEN || '').trim();
  if (env.JOULE_E2E_REQUIRE_AUTH === '1' && !adminToken) {
    throw new Error('缺少生产只读验收口令 PROD_ADMIN_TOKEN');
  }
  return {
    tier: 'prod',
    origin,
    commit,
    adminToken,
    hasAdminToken: adminToken.length > 0,
    readOnly: true,
    workers: 1,
    tests: ['tests/prod-verify.e2e.ts'],
  };
}
