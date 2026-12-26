import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Browser } from '@e2e-dev/web';
import { expect } from 'e2e';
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

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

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
  const parsed: Promise<T> = response.json();
  return parsed;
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

export async function assertNoOverflow(browser: Browser, label: string) {
  const dims = await browser.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
  assert.ok(dims.scroll <= dims.inner, `${label} 横向溢出: scrollWidth=${dims.scroll} > innerWidth=${dims.inner}`);
}

export async function waitForModuleReady(browser: Browser, modId: string) {
  await expect(async () => {
    assert.equal(
      await browser.evaluate(
        expected =>
          document.body.classList.contains('in-module') &&
          document.getElementById('module-stage')?.dataset.module === expected &&
          Boolean(document.querySelector('#module-stage .m-title')?.textContent?.trim()),
        modId,
      ),
      true,
    );
  }).toPass({ timeout: 10_000 });
}

export async function assertChatAtBottom(browser: Browser, label: string) {
  await expect(async () => {
    const dims = await browser.evaluate(() => {
      const b = document.getElementById('chat-stream-box');
      return b ? { st: b.scrollTop, ch: b.clientHeight, sh: b.scrollHeight } : null;
    });
    assert.ok(
      dims && dims.ch > 0 && dims.sh > dims.ch + 200 && dims.st > 150 && dims.st + dims.ch >= dims.sh - 4,
      `${label} 未贴底: ${JSON.stringify(dims)}`,
    );
  }).toPass({ timeout: 10_000 });
}

export async function setField(browser: Browser, selector: string, value: string, eventName: 'input' | 'change' = 'input') {
  await expect(browser.locator(selector)).toHaveCount(1);
  await browser.evaluate((arg: { sel: string; val: string; ev: string }) => {
    const node = document.querySelector(arg.sel);
    if (!node) throw new Error('missing control: ' + arg.sel);
    const drawer = node.closest('details');
    if (drawer && !drawer.open) drawer.open = true;
    if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement) {
      node.value = arg.val;
      node.dispatchEvent(new Event(arg.ev, { bubbles: true }));
    }
  }, { sel: selector, val: value, ev: eventName });
}

export async function openDrawerFor(browser: Browser, selector: string) {
  await browser.evaluate((sel: string) => {
    const node = document.querySelector(sel);
    const drawer = node instanceof HTMLDetailsElement ? node : node?.closest('details');
    if (drawer && !drawer.open) drawer.open = true;
  }, selector);
}

export async function submitForm(browser: Browser, selector: string) {
  await expect(browser.locator(selector)).toHaveCount(1);
  await openDrawerFor(browser, selector);
  await browser.evaluate((sel: string) => {
    const form = document.querySelector(sel);
    if (!(form instanceof HTMLFormElement)) throw new Error('missing form: ' + sel);
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  }, selector);
}

export const clickWait = async (browser: Browser, sel: string, method: string, url: string | RegExp) =>
  (await Promise.all([browser.waitForResponse({ method, url }), browser.locator(sel).click()]))[0];

export const submitWait = async (browser: Browser, sel: string, method: string, url: string | RegExp) =>
  (await Promise.all([browser.waitForResponse({ method, url }), submitForm(browser, sel)]))[0];

export async function clearRoutes(app: { open(path: string): Promise<unknown> }, browser: Browser) {
  await app.open('/healthz').catch(() => {});
  await browser.unrouteAll();
}

export const controlVal = (browser: Browser, id: string) =>
  browser.evaluate((elId: string) => {
    const el = document.getElementById(elId);
    return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement ? el.value : '';
  }, id);

const stat = (count: number, p50: number, p95 = p50) => ({ count, windowCount: count, p50, p95, min: p50, max: p95, avg: p50 });
const zeroCommits = { committed: 0, unchanged: 0, skipped: 0, failed: 0, unknown: 0 };

export function buildLayerfsDiagFixture(borrowed = false, epoch = 0, storage: 'scratch' | 'layerfs' = 'layerfs') {
  return {
    container: 'running',
    storage,
    instance: { active: 'basic', configured: 'basic', configuredScratch: 'lite', inlineCommit: true, restartRequired: false },
    resources: { capturedAt: Date.UTC(2026, 11, 1, 2, 11), cgroupMemoryBytes: 134217728, cgroupMemoryPeakBytes: 201326592, cgroupMemoryLimitBytes: 1073741824, cgroupCpuUsageMs: 420, cgroupPidsCurrent: 6, daemonPid: 102, daemonRssKb: 32768, daemonHwmKb: 49152, daemonThreads: 4 },
    subMounts: [{ mountKey: 'sub:sample-child', mountPath: '/workspaces/m/001122334455', branch: 'sa-sample-child', readOnly: false }],
    scratch: { hasBackup: false, sizeBytes: 0, updatedAt: null, expiresAt: null },
    lifecycle: {
      phase: 'running_keepalive', keepaliveActive: true, keepaliveArmed: true, prewarmedPending: false, idleTimeoutMs: 600_000, baseExpiresAt: 1000, idleExpiresAt: 2000,
      recentActiveOps: 3, workspaceOpCount: 4, coldStartCount: 1, coldStartRatio: 0.25, warmHitCount: 3, workspaceErrorCount: 0, workspaceErrorRate: 0,
      keepaliveArmedCount: 1, keepaliveHitCount: 1, keepaliveCappedCount: 0, keepaliveExtraSec: 45, prewarmAttempts: 1, prewarmCoalesced: 0, prewarmHits: 1,
      prewarmWasted: 0, prewarmFailures: 0, prewarmErrorRate: 0, prewarmHitRate: 1, prewarmExtraSec: 0, extraContainerSeconds: 45, firstOpCount: 1, lastFirstOpMs: 380, firstOpP50Ms: 380, firstOpP95Ms: 380,
    },
    layerfs: storage !== 'layerfs' ? null : {
      configured: true, storeEpoch: epoch, ...(borrowed ? { borrowed: true } : {}), objects: epoch > 0 ? 0 : 3, bytes: epoch > 0 ? 0 : 2048, maxBytes: 1048576, truncated: false,
      lastColdStart: {
        startedAt: Date.UTC(2026, 11, 1, 2, 10), operation: 'exec', totalMs: 412, phases: { reset: 8, credentials: 6, mount: 310, execute: 52, commit: 36 },
        mountLockWaitMs: 9, mountLockHoldMs: 301,
        helper: { ms: 295, startupMs: 45, containerMs: 4, execRequestMs: 6, ipcMs: 10, steps: [{ name: 'mount', ms: 180, spans: [] }] },
        executeDetail: { containerMs: 1, execRequestMs: 4, ipcMs: 7, startupMs: 28, helperMs: 12, commandMs: 8 },
        commitDetail: { containerMs: 1, execRequestMs: 3, ipcMs: 5, startupMs: 22, helperMs: 5, cliMs: 27, cliSteps: { dispatchMs: 1, byNameMs: 3, recordsMs: 2, hostArgsMs: 1, storeOpenMs: 5, commitRpcMs: 12, closeStoresMs: 1, closeSessionsMs: 2 }, daemonMs: 14 },
        commitStatus: 'unchanged', committed: false, commitMode: 'inline', samplingOverheadMs: 1,
      },
      lastColdStartFailure: {
        startedAt: Date.UTC(2026, 11, 1, 2, 9), operation: 'exec', totalMs: 180, phases: { reset: 5, credentials: 4, mount: 171 },
        commitStatus: 'unknown', committed: false, setupFailure: { failedStep: 'branch', subStep: 'branch_get', lastCompletedStep: 'connect', errorClass: 'cli_error', cliCode: 'Busy' },
      },
      warm: {
        updatedAt: Date.UTC(2026, 11, 1, 2, 11), windowSize: 128, totalOps: 5, coldStarts: 1,
        commitCounts: { ...zeroCommits, committed: 2, unchanged: 1, skipped: 2 },
        coldCommitCounts: { ...zeroCommits, unchanged: 1 },
        commitModes: { inline: 1, separate: 2, skipped: 2 },
        byOperation: {
          read: { count: 2, windowCount: 2, failedCount: 0, commitCounts: { ...zeroCommits, skipped: 2 }, totalMs: stat(2, 14, 18), executeMs: stat(2, 13, 17), breakdown: { ioMs: stat(2, 3, 4) } },
          exec: { count: 1, windowCount: 1, failedCount: 0, commitCounts: { ...zeroCommits, unchanged: 1 }, totalMs: stat(1, 38), executeMs: stat(1, 18), commitMs: stat(1, 19), breakdown: { cliMs: stat(1, 15), storeOpenMs: stat(1, 4), commitRpcMs: stat(1, 9) } },
          mutate: { count: 2, windowCount: 2, failedCount: 0, commitCounts: { ...zeroCommits, committed: 2 }, totalMs: stat(2, 44, 52), executeMs: stat(2, 16, 20), commitMs: stat(2, 27, 31), breakdown: { cliMs: stat(2, 21, 25), daemonMs: stat(2, 11, 13) } },
        },
        byCommitStatus: {
          committed: { count: 2, windowCount: 2, failedCount: 0, commitCounts: { ...zeroCommits, committed: 2 }, totalMs: stat(2, 44, 52), commitMs: stat(2, 27, 31), breakdown: {} },
          unchanged: { count: 1, windowCount: 1, failedCount: 0, commitCounts: { ...zeroCommits, unchanged: 1 }, totalMs: stat(1, 38), commitMs: stat(1, 19), breakdown: {} },
          skipped: { count: 2, windowCount: 2, failedCount: 0, commitCounts: { ...zeroCommits, skipped: 2 }, totalMs: stat(2, 14, 18), breakdown: {} },
        },
        samplingOverheadMs: stat(5, 0, 1),
      },
    },
    objects: { files: [], totalBytes: 0, truncated: false },
  };
}

async function waitForOwnerIdle(minMessages: number) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const view = await admin<{ messages: Array<{ text?: string }>; active?: number; queued?: number }>('/admin/threads/owner/chat');
    if ((view.messages?.length ?? 0) >= minMessages && !view.active && !view.queued) return view;
    await delay(120);
  }
  throw new Error('等待主人会话落库超时');
}

export async function seedConsoleChatHistory(groupId: number) {
  for (let i = 0; i < 4; i++) {
    const text = Array.from({ length: 12 }, (_, idx) => `主人历史消息 #${i + 1} 第 ${idx + 1} 行：用于撑高真实会话流验证贴底与上翻保持。`).join('\n');
    await admin('/admin/threads/owner/chat', 'POST', { requestId: randomUUID(), text });
  }
  await waitForOwnerIdle(8);
  const harnessUrl = process.env.JOULE_E2E_HARNESS_URL;
  assert.ok(harnessUrl, '本地控制台套件需要 JOULE_E2E_HARNESS_URL 提供 OneBot 通道桥接');
  const inboundMarker = '演示群跨端消息-' + randomUUID().slice(0, 8);
  const res = await fetch(harnessUrl + '/onebot-inbound', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ groupId, userId: 10000001, nickname: '群友1', mention: true, text: inboundMarker + '\n' + Array.from({ length: 6 }, (_, idx) => `群消息细节第 ${idx + 1} 行`).join('\n') }),
  });
  assert.equal(res.status, 200);
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const view = await admin<{ messages: Array<{ text?: string }>; active?: number; queued?: number }>('/admin/threads/owner/chat');
    if (view.messages.some(m => m.text?.includes(inboundMarker)) && !view.active && !view.queued) return;
    await delay(120);
  }
  throw new Error('等待 OneBot 群消息汇入主人会话超时');
}
