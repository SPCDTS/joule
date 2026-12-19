import assert from 'node:assert/strict';
import { test } from '@e2e-dev/web';
import { expect, secrets } from 'e2e';
import {
  admin,
  authorization,
  installBrowserReadOnlyGuard,
  request,
  waitForDeploymentReady,
} from '../support.ts';
import { assertAllowedE2ERequest, commit, hasAdminToken, origin } from '../target.mjs';

test.beforeAll(async () => {
  await waitForDeploymentReady({ requireAuth: hasAdminToken });
});

test('生产公开探针、静态资源缓存指纹与只读写保护守卫核验', async () => {
  const live = await request('/healthz');
  assert.equal(live.status, 200);
  assert.match(live.headers.get('cache-control') ?? '', /no-store/i);
  assert.deepEqual(await live.json(), { ok: true });

  const landing = await request('/');
  assert.equal(landing.status, 200);
  assert.match(landing.headers.get('content-security-policy') ?? '', /script-src 'self'/);
  const etag = landing.headers.get('etag');
  await landing.arrayBuffer();
  if (etag) {
    const cached = await request('/', { headers: { 'If-None-Match': etag } });
    assert.equal(cached.status, 304);
  }

  const adminPage = await request('/admin/');
  assert.equal(adminPage.status, 200);
  const linkHeader = adminPage.headers.get('link') ?? '';
  assert.match(linkHeader, /rel=modulepreload/);
  const html = await adminPage.text();
  const preloadMatches = [...linkHeader.matchAll(/<([^>]+)>;\s*rel=modulepreload/g)].map(m => m[1]!);
  assert.ok(preloadMatches.length > 0, '管理台缺少 modulepreload 资源头');
  for (const assetPath of preloadMatches) {
    assert.ok(html.includes(assetPath), '管理台 HTML 未包含预加载脚本: ' + assetPath);
    const assetRes = await request(assetPath);
    assert.equal(assetRes.status, 200, '静态分包不可达: ' + assetPath);
    await assetRes.arrayBuffer();
  }

  assert.equal((await request('/admin/overview')).status, 401);

  assert.throws(
    () => assertAllowedE2ERequest('POST', '/admin/threads/owner/chat', { readOnly: true, origin }),
    /生产只读验收禁止写请求/,
  );
  assert.throws(
    () => assertAllowedE2ERequest('PUT', '/admin/settings', { readOnly: true, origin }),
    /生产只读验收禁止写请求/,
  );
  assert.throws(
    () => assertAllowedE2ERequest('DELETE', '/admin/mind/memories/11111111-1111-4111-8111-111111111111', { readOnly: true, origin }),
    /生产只读验收禁止写请求/,
  );
});

test('生产受保护健康报告、存量 DO 状态与外部连接只读核验', async () => {
  test.skip(!hasAdminToken, '未提供 PROD_ADMIN_TOKEN，跳过受保护只读探针');
  const healthRes = await request('/admin/health', { headers: authorization() });
  assert.equal(healthRes.status, 200);
  const report = await healthRes.json();
  assert.equal(report.commit, commit);
  for (const key of ['worker', 'requests', 'r2']) {
    assert.equal(report.components[key], 'ready', '核心组件未就绪: ' + key);
  }
  for (const key of ['events', 'schedule', 'mcp']) {
    assert.notEqual(report.components[key], 'unavailable', '权威 DO 不可用: ' + key);
  }

  const cua = await admin<{ configured: boolean; enabled: boolean; online: boolean; devices: unknown[] }>('/admin/cua/devices');
  assert.equal(typeof cua.configured, 'boolean');
  assert.ok(Array.isArray(cua.devices));
});

test('生产管理台真实浏览器只读巡检且零业务写请求', async ({ app, browser }) => {
  test.skip(!hasAdminToken, '未提供 PROD_ADMIN_TOKEN，跳过受保护浏览器只读巡检');
  const guard = await installBrowserReadOnlyGuard(browser);
  await browser.addInitScript(() => {
    const bucket: string[] = [];
    Object.defineProperty(window, '__e2eRuntimeErrors', { value: bucket, configurable: true });
    addEventListener('error', ev => { bucket.push(String(ev.message || ev.error || 'error')); });
    addEventListener('unhandledrejection', ev => { bucket.push(String(ev.reason || 'unhandledrejection')); });
  });

  await browser.setViewport({ width: 1440, height: 960 });
  await app.open('/admin/');
  const input = browser.locator('#login-token');
  await expect(input).toBeFocused();
  await input.fill(secrets.get('adminToken'));
  await Promise.all([
    browser.waitForResponse({ method: 'POST', url: '**/admin/session' }),
    browser.locator('#login-form button').click(),
  ]);
  await expect(browser.locator('#commit')).toContainText(commit);
  await expect(browser.locator('#logout')).toBeVisible();

  for (const hash of ['#v=diag', '#v=usage', '#v=mcp/cua']) {
    await browser.goto('/admin/' + hash);
    await expect(browser.locator('#module-stage .m-title')).toBeVisible();
  }

  const runtimeErrors = await browser.evaluate(() => (window as unknown as { __e2eRuntimeErrors?: string[] }).__e2eRuntimeErrors ?? []);
  assert.deepEqual(runtimeErrors, []);
  guard.assertClean();
});
