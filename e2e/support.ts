import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { Browser } from '@e2e-dev/web';
import {
  adminToken,
  assertAllowedE2ERequest,
  commit,
  hasAdminToken,
  isAllowedReadOnlyRequest,
  origin,
  readOnly,
  tier,
} from './target.mjs';

export const authorization = (): Record<string, string> =>
  hasAdminToken ? { Authorization: 'Bearer ' + adminToken } : {};

export function request(path: string, options: RequestInit = {}) {
  const method = options.method ?? 'GET';
  assertAllowedE2ERequest(method, path, { readOnly, origin });
  return fetch(new URL(path, origin), {
    ...options,
    redirect: 'error',
    signal: options.signal ?? AbortSignal.timeout(10_000),
  });
}

export async function admin<T = any>(path: string, method = 'GET', data?: unknown): Promise<T> {
  assertAllowedE2ERequest(method, path, { readOnly, origin });
  const headers: Record<string, string> = { ...authorization() };
  if (data !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(new URL(path, origin), {
    method,
    headers,
    ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  assert.ok(response.ok, method + ' ' + path.split('?')[0] + ' HTTP ' + response.status);
  return response.json() as Promise<T>;
}

export async function waitForDeploymentReady(options: { requireAuth?: boolean } = {}) {
  const requireAuth = options.requireAuth ?? true;
  const deadline = Date.now() + 90_000;
  const stableMs = tier === 'local' ? 0 : tier === 'prod' ? 10_000 : 30_000;
  const pollMs = tier === 'local' ? 150 : 3000;
  let readySince: number | undefined;
  let reason = '尚未收到响应';
  do {
    try {
      const live = await request('/healthz');
      assert.equal(live.status, 200);
      assert.deepEqual(await live.json(), { ok: true });
      if (requireAuth) {
        const health = await request('/admin/health', { headers: authorization() });
        if (health.status === 401) throw new Error('管理口令未被目标环境接受');
        assert.equal(health.status, 200);
        const report = await health.json();
        assert.equal(report.commit, commit, '提交号不匹配');
        for (const name of ['worker', 'requests', 'r2']) {
          assert.equal(report.components[name], 'ready', name + ' 未就绪');
        }
        const login = await request('/admin/session', {
          method: 'POST',
          headers: { Origin: origin, 'X-Joule-Admin': '1', 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: adminToken }),
        });
        assert.equal(login.status, 200, '登录探针 HTTP ' + login.status);
        assert.ok(login.headers.has('set-cookie'), '登录探针未签发 Cookie');
        await login.arrayBuffer();
      }
      readySince ??= Date.now();
      if (Date.now() - readySince >= stableMs) return;
      reason = '部署就绪信号尚未持续稳定窗口';
    } catch (error) {
      readySince = undefined;
      reason = error instanceof Error ? error.message : String(error);
    }
    await delay(pollMs);
  } while (Date.now() < deadline);
  throw new Error('等待部署就绪超时。' + reason);
}

export async function requireModel() {
  const health = await request('/admin/health', { headers: authorization() });
  assert.equal(health.status, 200);
  const report = await health.json();
  assert.equal(
    report.components.model,
    'ready',
    '当前环境需要配置可用的模型凭据：' + (report.model?.unavailable ?? 'unknown'),
  );
}

export async function installBrowserReadOnlyGuard(browser: Browser) {
  const blocked: string[] = [];
  await browser.route('**/*', async route => {
    const req = route.request;
    if (!isAllowedReadOnlyRequest(req.method, req.url, origin)) {
      blocked.push(req.method.toUpperCase() + ' ' + new URL(req.url).pathname);
      await route.abort();
      return;
    }
    await route.continue();
  });
  return {
    blocked,
    assertClean() {
      assert.deepEqual(blocked, [], '生产只读浏览器巡检拦截到非预期写请求: ' + blocked.join(', '));
    },
  };
}
