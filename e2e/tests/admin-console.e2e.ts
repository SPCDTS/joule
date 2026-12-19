import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type Browser } from '@e2e-dev/web';
import { expect, secrets } from 'e2e';
import { admin, authorization, request, waitForDeploymentReady } from '../support.ts';
import { commit } from '../target.mjs';

const GROUP_ID = 200000001;
const DEMO_NOTE_KEY = 'home/notes/demo.md';

let seededScheduleId = '';
let extraSandboxId = '';

async function waitForThreadIdle(threadKey: string, minMessages: number) {
  const encoded = encodeURIComponent(threadKey);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const res = await request(`/admin/threads/${encoded}/chat`, { headers: authorization() });
    if (res.status === 404) {
      await delay(120);
      continue;
    }
    assert.equal(res.status, 200, `GET /admin/threads/${threadKey}/chat HTTP ${res.status}`);
    const view = await res.json() as { messages: unknown[]; active?: number; queued?: number };
    if ((view.messages?.length ?? 0) >= minMessages && !view.active && !view.queued) return;
    await delay(120);
  }
  throw new Error('等待会话消息落库超时: ' + threadKey);
}

async function seedChatHistory() {
  for (let i = 0; i < 4; i++) {
    const lines = Array.from({ length: 12 }, (_, idx) => `主人历史消息 #${i + 1} 第 ${idx + 1} 行：用于撑高真实会话流验证贴底与上翻保持。`).join('\n');
    await admin('/admin/threads/owner/chat', 'POST', { requestId: randomUUID(), text: lines });
  }
  await waitForThreadIdle('owner', 8);

  const harnessUrl = process.env.JOULE_E2E_HARNESS_URL;
  assert.ok(harnessUrl, '本地控制台套件需要 JOULE_E2E_HARNESS_URL 提供 OneBot 通道桥接');
  const inboundMarker = '演示群跨端消息-' + randomUUID().slice(0, 8);
  const res = await fetch(harnessUrl + '/onebot-inbound', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      groupId: GROUP_ID,
      userId: 10000001,
      nickname: '群友1',
      mention: true,
      text: inboundMarker + '\n' + Array.from({ length: 6 }, (_, idx) => `群消息细节第 ${idx + 1} 行`).join('\n'),
    }),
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

async function assertNoOverflow(browser: Browser, label: string) {
  const dims = await browser.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    inner: window.innerWidth,
  }));
  assert.ok(dims.scroll <= dims.inner, `${label} 横向溢出: scrollWidth=${dims.scroll} > innerWidth=${dims.inner}`);
}

async function waitForModuleReady(browser: Browser, modId: string) {
  await expect(async () => {
    const ready = await browser.evaluate(expected => (
      document.body.classList.contains('in-module')
      && document.getElementById('module-stage')?.dataset.module === expected
      && Boolean(document.querySelector('#module-stage .m-title')?.textContent?.trim())
    ), modId);
    assert.equal(ready, true);
  }).toPass({ timeout: 10_000 });
}

async function assertChatAtBottom(browser: Browser, label: string) {
  await expect(async () => {
    const dims = await browser.evaluate(() => {
      const box = document.getElementById('chat-stream-box');
      if (!box) return null;
      return { st: box.scrollTop, ch: box.clientHeight, sh: box.scrollHeight };
    });
    assert.ok(
      dims && dims.ch > 0 && dims.sh > dims.ch + 200 && dims.st > 150 && dims.st + dims.ch >= dims.sh - 4,
      `${label} 未贴底: ${JSON.stringify(dims)}`,
    );
  }).toPass({ timeout: 10_000 });
}

const layerfsDiagFixture = {
  container: 'running',
  storage: 'layerfs',
  instance: { active: 'basic', configured: 'basic', configuredScratch: 'lite', inlineCommit: true, restartRequired: false },
  resources: {
    capturedAt: Date.UTC(2026, 11, 1, 2, 11),
    cgroupMemoryBytes: 128 * 1024 * 1024,
    cgroupMemoryPeakBytes: 192 * 1024 * 1024,
    cgroupMemoryLimitBytes: 1024 * 1024 * 1024,
    cgroupCpuUsageMs: 420,
    cgroupPidsCurrent: 6,
    daemonPid: 102,
    daemonRssKb: 32768,
    daemonHwmKb: 49152,
    daemonThreads: 4,
  },
  subMounts: [{ mountKey: 'sub:sample-child', mountPath: '/workspaces/m/001122334455', branch: 'sa-sample-child', readOnly: false }],
  scratch: { hasBackup: false, sizeBytes: 0, updatedAt: null, expiresAt: null },
  layerfs: {
    configured: true,
    objects: 3,
    bytes: 2048,
    maxBytes: 1048576,
    truncated: false,
    lastColdStart: {
      startedAt: Date.UTC(2026, 11, 1, 2, 10),
      operation: 'exec',
      totalMs: 412,
      phases: { reset: 8, credentials: 6, mount: 310, execute: 52, commit: 36 },
      helper: { ms: 295, startupMs: 45, containerMs: 4, execRequestMs: 6, ipcMs: 10, steps: [{ name: 'mount', ms: 180, spans: [] }] },
      executeDetail: { containerMs: 1, execRequestMs: 4, ipcMs: 7, startupMs: 28, helperMs: 12, commandMs: 8 },
      commitDetail: {
        containerMs: 1,
        execRequestMs: 3,
        ipcMs: 5,
        startupMs: 22,
        helperMs: 5,
        cliMs: 27,
        cliSteps: { dispatchMs: 1, byNameMs: 3, recordsMs: 2, hostArgsMs: 1, storeOpenMs: 5, commitRpcMs: 12, closeStoresMs: 1, closeSessionsMs: 2 },
        daemonMs: 14,
      },
      commitStatus: 'unchanged',
      committed: false,
      commitMode: 'inline',
      samplingOverheadMs: 1,
    },
    warm: {
      updatedAt: Date.UTC(2026, 11, 1, 2, 11),
      windowSize: 128,
      totalOps: 5,
      coldStarts: 1,
      commitCounts: { committed: 2, unchanged: 1, skipped: 2, failed: 0, unknown: 0 },
      coldCommitCounts: { committed: 0, unchanged: 1, skipped: 0, failed: 0, unknown: 0 },
      commitModes: { inline: 1, separate: 2, skipped: 2 },
      byOperation: {
        read: { count: 2, windowCount: 2, failedCount: 0, commitCounts: { committed: 0, unchanged: 0, skipped: 2, failed: 0, unknown: 0 }, totalMs: { count: 2, windowCount: 2, p50: 14, p95: 18, min: 10, max: 18, avg: 14 }, executeMs: { count: 2, windowCount: 2, p50: 13, p95: 17, min: 9, max: 17, avg: 13 }, breakdown: { ioMs: { count: 2, windowCount: 2, p50: 3, p95: 4, min: 2, max: 4, avg: 3 } } },
        exec: { count: 1, windowCount: 1, failedCount: 0, commitCounts: { committed: 0, unchanged: 1, skipped: 0, failed: 0, unknown: 0 }, totalMs: { count: 1, windowCount: 1, p50: 38, p95: 38, min: 38, max: 38, avg: 38 }, executeMs: { count: 1, windowCount: 1, p50: 18, p95: 18, min: 18, max: 18, avg: 18 }, commitMs: { count: 1, windowCount: 1, p50: 19, p95: 19, min: 19, max: 19, avg: 19 }, breakdown: { cliMs: { count: 1, windowCount: 1, p50: 15, p95: 15, min: 15, max: 15, avg: 15 }, storeOpenMs: { count: 1, windowCount: 1, p50: 4, p95: 4, min: 4, max: 4, avg: 4 }, commitRpcMs: { count: 1, windowCount: 1, p50: 9, p95: 9, min: 9, max: 9, avg: 9 } } },
        mutate: { count: 2, windowCount: 2, failedCount: 0, commitCounts: { committed: 2, unchanged: 0, failed: 0, skipped: 0, unknown: 0 }, totalMs: { count: 2, windowCount: 2, p50: 44, p95: 52, min: 36, max: 52, avg: 44 }, executeMs: { count: 2, windowCount: 2, p50: 16, p95: 20, min: 12, max: 20, avg: 16 }, commitMs: { count: 2, windowCount: 2, p50: 27, p95: 31, min: 23, max: 31, avg: 27 }, breakdown: { cliMs: { count: 2, windowCount: 2, p50: 21, p95: 25, min: 17, max: 25, avg: 21 }, daemonMs: { count: 2, windowCount: 2, p50: 11, p95: 13, min: 9, max: 13, avg: 11 } } },
      },
      byCommitStatus: {
        committed: { count: 2, windowCount: 2, failedCount: 0, commitCounts: { committed: 2, unchanged: 0, skipped: 0, failed: 0, unknown: 0 }, totalMs: { count: 2, windowCount: 2, p50: 44, p95: 52, min: 36, max: 52, avg: 44 }, commitMs: { count: 2, windowCount: 2, p50: 27, p95: 31, min: 23, max: 31, avg: 27 }, breakdown: {} },
        unchanged: { count: 1, windowCount: 1, failedCount: 0, commitCounts: { committed: 0, unchanged: 1, skipped: 0, failed: 0, unknown: 0 }, totalMs: { count: 1, windowCount: 1, p50: 38, p95: 38, min: 38, max: 38, avg: 38 }, commitMs: { count: 1, windowCount: 1, p50: 19, p95: 19, min: 19, max: 19, avg: 19 }, breakdown: {} },
        skipped: { count: 2, windowCount: 2, failedCount: 0, commitCounts: { committed: 0, unchanged: 0, skipped: 2, failed: 0, unknown: 0 }, totalMs: { count: 2, windowCount: 2, p50: 14, p95: 18, min: 10, max: 18, avg: 14 }, breakdown: {} },
      },
      samplingOverheadMs: { count: 5, windowCount: 5, p50: 0, p95: 1, min: 0, max: 1, avg: 0.2 },
    },
  },
  objects: { files: [], totalBytes: 0, truncated: false },
};

test.beforeAll(async () => {
  await waitForDeploymentReady({ requireAuth: true });
  const schedule = await admin<{ id: string }>('/admin/schedules', 'POST', {
    name: '农历中秋',
    prompt: '祝节日快乐',
    conversation: 'owner',
    rule: { kind: 'lunar', freq: 'yearly', month: 8, day: 15, hour: 9, minute: 0, leap: 'skip' },
  });
  seededScheduleId = schedule.id;

  const resource = await admin<{ id: string }>('/admin/threads/owner/workspace/resources', 'POST', {
    label: '代码审计',
    storage: 'scratch',
  });
  extraSandboxId = resource.id;

  const putNote = await request('/admin/threads/owner/workspace/file?key=' + encodeURIComponent(DEMO_NOTE_KEY), {
    method: 'PUT',
    headers: { ...authorization(), 'Content-Type': 'text/plain; charset=utf-8' },
    body: '# 示例笔记\n持久文件正文',
  });
  assert.equal(putNote.status, 200);
  await putNote.arrayBuffer();

  await seedChatHistory();
});

test.afterAll(async () => {
  await Promise.allSettled([
    seededScheduleId ? admin(`/admin/schedules/${seededScheduleId}/delete`, 'POST', {}) : Promise.resolve(),
    extraSandboxId ? admin(`/admin/threads/owner/workspace/resources/${extraSandboxId}`, 'DELETE') : Promise.resolve(),
    request('/admin/threads/owner/workspace/file?key=' + encodeURIComponent(DEMO_NOTE_KEY), {
      method: 'DELETE',
      headers: authorization(),
    }),
  ]);
});

test.setup('建立管理台全模块巡检会话', { sessions: ['console-admin'] }, async ({ app, browser, session }) => {
  await app.open('/admin/');
  await browser.locator('#login-token').fill(secrets.get('adminToken'));
  await Promise.all([
    browser.waitForResponse({ method: 'POST', url: '**/admin/session' }),
    browser.locator('#login-form button').click(),
  ]);
  await expect(browser.locator('#commit')).toContainText(commit);
  await session.save('console-admin');
});

test('空间总览 HUD、11 模块与 Subtab 巡检、键盘返回及桌面/窄屏零横向溢出', { session: 'console-admin' }, async ({ app, browser }) => {
  await browser.addInitScript(() => {
    const bucket: string[] = [];
    Object.defineProperty(window, '__e2eConsoleErrors', { value: bucket, configurable: true });
    addEventListener('error', ev => { bucket.push(String(ev.message || ev.error || 'error')); });
    addEventListener('unhandledrejection', ev => { bucket.push(String(ev.reason || 'unhandledrejection')); });
  });

  await browser.setViewport({ width: 1440, height: 960 });
  await app.open('/admin/');
  await expect(browser.locator('#logout')).toBeVisible();
  await expect(browser.locator('#nodes-layer .node')).toHaveCount(9);
  assert.equal(await browser.evaluate(() => document.getElementById('login-form')?.hidden), true);
  assert.equal(await browser.evaluate(() => document.getElementById('command-box')?.hidden), false);
  assert.equal(await browser.evaluate(() => document.getElementById('env-pop')?.hidden), true);
  assert.equal(await browser.evaluate(() => document.getElementById('commit')?.textContent), commit);

  const commitWidth = await browser.evaluate(() => document.getElementById('commit')?.getBoundingClientRect().width ?? 0);
  assert.ok(commitWidth > 0 && commitWidth < 90, `commit 应裁剪至约 7ch 宽度，实际 ${commitWidth}`);
  await assertNoOverflow(browser, 'desktop-1440-hub');

  for (const hash of ['#v=im', '#v=qq']) {
    await browser.evaluate(h => { location.hash = h; }, hash);
    await waitForModuleReady(browser, 'qq');
    await expect(browser.locator('#module-stage .m-title')).toHaveText('IM');
    await browser.keyboard.press('Escape');
    await expect(async () => {
      assert.equal(await browser.evaluate(() => document.body.classList.contains('in-module')), false);
    }).toPass();
  }

  const hubModules: Array<[string, string]> = [
    ['#joule-wrap', 'chat'],
    ['.node[data-id="qq"] .pixel-obj', 'qq'],
    ['.node[data-id="model"] .pixel-obj', 'model'],
    ['.node[data-id="usage"] .pixel-obj', 'usage'],
    ['.node[data-id="memory"] .pixel-obj', 'memory'],
    ['.node[data-id="events"] .pixel-obj', 'events'],
    ['.node[data-id="cron"] .pixel-obj', 'cron'],
    ['.node[data-id="sandbox"] .pixel-obj', 'sandbox'],
    ['.node[data-id="mcp"] .pixel-obj', 'mcp'],
    ['.node[data-id="proposals"] .pixel-obj', 'proposals'],
    ['#core-status-pill', 'diag'],
  ];
  const subtabChecks: Record<string, [string, string[]]> = {
    memory: ['data-mtab', ['entries', 'mind', 'commitments', 'skills', 'threads']],
    events: ['data-etab', ['sources', 'mail', 'audit']],
    mcp: ['data-mcptab', ['servers', 'cua', 'cf']],
    proposals: ['data-ptab', ['proposals', 'inbox']],
    diag: ['data-dtab', ['health', 'policy', 'alerts', 'ops']],
  };

  for (const [trigger, modId] of hubModules) {
    await browser.locator(trigger).click();
    await waitForModuleReady(browser, modId);
    if (modId === 'chat') {
      await assertChatAtBottom(browser, '首次从总览进入会话');
      const cv = await browser.evaluate(() => {
        const el = document.querySelector('.chat-turn');
        return el ? getComputedStyle(el).contentVisibility : '';
      });
      assert.equal(cv, 'visible');
    }
    await assertNoOverflow(browser, `desktop-1440-${modId}`);
    const subtabs = subtabChecks[modId];
    if (subtabs) {
      const [attr, tabs] = subtabs;
      for (const tab of tabs) {
        const tabLocator = browser.locator(`[${attr}="${tab}"]`);
        await tabLocator.click();
        await expect(browser).toHaveClass(tabLocator, /is-on/);
        await assertNoOverflow(browser, `desktop-1440-${modId}-${tab}`);
      }
    }
    if (modId === 'cron') {
      await expect(browser.locator('#module-stage')).toContainText('农历中秋');
    }
    await browser.keyboard.press('Escape');
    await expect(async () => {
      assert.equal(await browser.evaluate(() => document.body.classList.contains('in-module')), false);
    }).toPass();
  }

  await browser.locator('#joule-wrap').click();
  await waitForModuleReady(browser, 'chat');
  await assertChatAtBottom(browser, '返回总览后重进会话');

  await browser.setViewport({ width: 1920, height: 1080 });
  await assertNoOverflow(browser, 'desktop-1920-chat');
  await browser.keyboard.press('Escape');
  await expect(async () => {
    assert.equal(await browser.evaluate(() => document.body.classList.contains('in-module')), false);
  }).toPass();
  await assertNoOverflow(browser, 'desktop-1920-hub');

  for (const width of [390, 320]) {
    await browser.setViewport({ width, height: 844 });
    await assertNoOverflow(browser, `mobile-${width}-hub`);
    await browser.evaluate(() => { location.hash = '#v=chat'; });
    await waitForModuleReady(browser, 'chat');
    await assertNoOverflow(browser, `mobile-${width}-chat`);
    await browser.evaluate(() => { location.hash = '#v=diag/policy'; });
    await waitForModuleReady(browser, 'diag');
    await assertNoOverflow(browser, `mobile-${width}-diag-policy`);
    await browser.evaluate(() => { location.hash = '#v=sandbox'; });
    await waitForModuleReady(browser, 'sandbox');
    await assertNoOverflow(browser, `mobile-${width}-sandbox`);
    await browser.keyboard.press('Escape');
    await expect(async () => {
      assert.equal(await browser.evaluate(() => document.body.classList.contains('in-module')), false);
    }).toPass();
  }

  const runtimeErrors = await browser.evaluate(() => (window as unknown as { __e2eConsoleErrors?: string[] }).__e2eConsoleErrors ?? []);
  assert.deepEqual(runtimeErrors, []);
});

test('权限矩阵真实落库、沙箱持久文件预览与 LayerFS 遥测面板窄屏无溢出', { session: 'console-admin' }, async ({ app, browser }) => {
  const beforePolicy = await admin<{ revision: string; value: { owner: string[]; autonomous: string[]; external: string[] } }>('/admin/tool-policy');
  const hadAutoSubagent = beforePolicy.value.autonomous.includes('subagent');
  try {
    await browser.setViewport({ width: 1440, height: 960 });
    await app.open('/admin/#v=diag/policy');
    await waitForModuleReady(browser, 'diag');
    await expect(browser.locator('#pol-q')).toBeVisible();
    await browser.locator('#pol-q').fill('subagent');
    await browser.locator('[data-pol="auto:subagent"]').click();
    const [putRes] = await Promise.all([
      browser.waitForResponse({ method: 'PUT', url: '**/admin/tool-policy' }),
      browser.locator('#pol-save').click(),
    ]);
    assert.equal(putRes.status, 200);
    const updatedPolicy = await admin<{ value: { autonomous: string[] } }>('/admin/tool-policy');
    assert.equal(updatedPolicy.value.autonomous.includes('subagent'), !hadAutoSubagent);
  } finally {
    const latest = await admin<{ revision: string; value: { owner: string[]; autonomous: string[]; external: string[] } }>('/admin/tool-policy');
    if (latest.value.autonomous.includes('subagent') !== hadAutoSubagent) {
      await admin('/admin/tool-policy', 'PUT', { value: beforePolicy.value, expected: latest.revision });
    }
  }

  await browser.route('**/admin/threads/owner/workspace?*', async route => {
    const url = new URL(route.request.url);
    if (url.searchParams.get('sandboxId') === extraSandboxId) {
      await route.fulfill({ status: 200, json: layerfsDiagFixture });
      return;
    }
    await route.continue();
  });

  await browser.goto('/admin/#v=sandbox');
  await waitForModuleReady(browser, 'sandbox');
  await expect(browser.locator('#module-stage')).toContainText('代码审计');
  await expect(browser.locator(`[data-sb-file="${DEMO_NOTE_KEY}"]`)).toBeVisible();
  await browser.locator(`[data-sb-file="${DEMO_NOTE_KEY}"]`).click();
  await expect(async () => {
    const val = await browser.evaluate(() => (document.getElementById('sb-editor') as HTMLTextAreaElement | null)?.value ?? '');
    assert.ok(val.includes('示例笔记'));
  }).toPass();

  await browser.locator(`[data-ws="${extraSandboxId}"]`).click();
  const diag = browser.locator('.sb-layerfs-diag');
  await expect(diag).toBeVisible();
  for (const snippet of ['实际提交 2', '无变更 2', '内联 exec+commit', 'daemon #102', 'byName 3 ms', 'storeOpen 5 ms', 'commitRpc(余) 12 ms']) {
    await expect(diag).toContainText(snippet);
  }
  await assertNoOverflow(browser, 'desktop-1440-sandbox-layerfs');

  for (const width of [390, 320]) {
    await browser.setViewport({ width, height: 844 });
    await assertNoOverflow(browser, `mobile-${width}-sandbox-layerfs`);
  }
  await browser.unrouteAll();
});

test('跨通道消息汇聚贴底、上翻不被实时 WebSocket 推送拉回、压缩与子任务轨迹闭环', { session: 'console-admin' }, async ({ app, browser }) => {
  await browser.setViewport({ width: 1440, height: 960 });
  await app.open('/admin/#v=chat');
  await waitForModuleReady(browser, 'chat');
  await expect(browser.locator('#chat-stream-box')).toContainText('演示群跨端消息-');
  await assertChatAtBottom(browser, '进入主人会话');

  await browser.evaluate(() => { location.hash = '#v=diag'; });
  await waitForModuleReady(browser, 'diag');
  await browser.evaluate(() => { location.hash = '#v=chat'; });
  await waitForModuleReady(browser, 'chat');
  await assertChatAtBottom(browser, '切回主人会话');

  await browser.evaluate(() => {
    const box = document.getElementById('chat-stream-box');
    if (!box) throw new Error('missing #chat-stream-box');
    box.scrollTop = 180;
    box.dispatchEvent(new Event('scroll'));
  });
  const livePushMarker = 'ws-push-' + randomUUID();
  await admin('/admin/threads/owner/chat', 'POST', {
    requestId: randomUUID(),
    text: livePushMarker + '\n' + '上翻后到达的实时消息\n'.repeat(4),
  });
  await expect(browser.locator(`.chat-turn .chat-message.assistant .chat-body:has-text("${livePushMarker}")`)).toBeVisible({ timeout: 30_000 });
  const scrollTopAfterPush = await browser.evaluate(() => document.getElementById('chat-stream-box')?.scrollTop ?? -1);
  assert.ok(Math.abs(scrollTopAfterPush - 180) <= 4, `用户上翻位置被实时推送覆盖: scrollTop=${scrollTopAfterPush}`);

  const subMarker = 'sub-' + randomUUID().slice(0, 8);
  await browser.locator('#chat-input').fill(`[e2e-sim:subagent:${subMarker}]`);
  await browser.locator('#chat-send').click();
  const subSpawnTurn = `.chat-turn:has(.chat-message.user .chat-body:has-text("${subMarker}"))`;
  const subReply = `.chat-turn:has(.chat-body:has-text("[子 agent 完成]")) .chat-message.assistant[data-source="web"] .chat-body:has-text("子任务回报:${subMarker}")`;
  await expect(browser.locator(subReply)).toBeVisible({ timeout: 30_000 });
  await browser.locator(`${subSpawnTurn} .chat-turn-link`).click();
  await expect(browser.locator('#trace-tree .execution-node').first()).toBeVisible();
  await browser.locator('#trace-close').click();
  await expect(browser.locator('#trace-tree')).toHaveCount(0);

  const [compactRes] = await Promise.all([
    browser.waitForResponse({ method: 'POST', url: '**/admin/threads/owner/compact' }),
    browser.locator('#chat-compact').click(),
  ]);
  assert.equal(compactRes.status, 202);
});

test('降级态下故障主题色与就绪健康态指示色解耦', { session: 'console-admin' }, async ({ app, browser }) => {
  await browser.route('**/admin/health', async route => {
    await route.fulfill({
      status: 200,
      json: {
        overall: 'degraded',
        sampledAt: Date.now(),
        commit,
        components: {
          worker: 'ready',
          bridge: 'degraded',
          model: 'ready',
          requests: 'ready',
          r2: 'ready',
          events: 'ready',
          schedule: 'ready',
          sandbox: 'ready',
          mcp: 'degraded',
        },
        alerts: { active: 0, unacked: 0 },
        requests: { detailBytes: 1024, maxDetailBytes: 134217728, detailUtilization: 0.001, recentErrors1h: 0, recentWarns1h: 0, latencyMs: 2 },
        r2: { status: 'ready' },
      },
    });
  });
  await browser.route('**/admin/overview', async route => {
    await route.fulfill({
      status: 200,
      json: {
        commit,
        bridge: { connected: false, selfId: '10001', ignored: 0 },
        model: { provider: 'faux', id: 'test' },
        sendRules: [],
        mcp: [],
        configured: { NAPCAT_TOKEN: true, QQ_OWNER: true },
        schedule: { active: 1, paused: 0 },
        events: { held: 0 },
        threads: [
          {
            key: 'owner',
            kind: 'owner',
            name: '主人会话',
            stats: { inbound: { queued: 0, done: 1, failed: 0 }, outbox: 0, memory: { active: 0, profileBytes: 0 }, subagents: { running: 0 }, lastSentAt: null },
          },
        ],
      },
    });
  });
  await browser.route('**/admin/alerts*', async route => {
    await route.fulfill({ status: 200, json: { alerts: [] } });
  });
  await browser.route('**/admin/deliveries*', async route => {
    await route.fulfill({
      status: 200,
      json: {
        deliveries: [
          { id: 'delivery-ok', state: 'sent', messageId: '42', createdAt: Date.now() },
          { id: 'delivery-failed', state: 'failed', error: 'IM 断线', createdAt: Date.now() },
        ],
      },
    });
  });

  await browser.setViewport({ width: 1440, height: 960 });
  await app.open('/admin/');
  await expect(browser.locator('body.degraded #core-status-text')).toHaveText('7/9 · IM');

  const danger = 'rgb(255, 90, 54)';
  const diagAccent = 'rgb(56, 189, 248)';
  const assertColor = async (
    selector: string,
    expected: string,
    options: { property?: string; pseudo?: string | null; count?: number } = {},
  ) => {
    const property = options.property ?? 'backgroundColor';
    const pseudo = options.pseudo ?? null;
    const colors = await browser.evaluate(
      (arg: { sel: string; prop: string; part: string | null }) =>
        Array.from(document.querySelectorAll(arg.sel), el => (getComputedStyle(el, arg.part) as unknown as Record<string, string>)[arg.prop] ?? ''),
      { sel: selector, prop: property, part: pseudo },
    );
    assert.ok(colors.length > 0, selector);
    if (options.count !== undefined) assert.equal(colors.length, options.count, selector);
    for (const color of colors) assert.equal(color, expected, `${selector}${pseudo ?? ''} ${property}`);
  };

  await browser.locator('#core-status-pill').click();
  await waitForModuleReady(browser, 'diag');
  await assertColor('.diag-beacon.is-err', danger, { count: 2 });
  const ok = await browser.evaluate(() => {
    const el = document.querySelector('.diag-beacon.is-ok');
    return el ? getComputedStyle(el).backgroundColor : '';
  });
  assert.notEqual(ok, '', '缺少就绪诊断信标');
  assert.notEqual(ok, danger, 'IM 降级时就绪组件不应显示故障红色');
  await assertColor('.diag-beacon.is-ok', ok, { count: 7 });
  await assertColor('#diag-probe', diagAccent);

  await browser.locator('[data-dtab="policy"]').click();
  await expect(browser.locator('.diag-cov-seg.is-enabled').first()).toBeVisible();
  await assertColor('.diag-cov-seg.is-enabled', diagAccent);

  await browser.locator('[data-dtab="alerts"]').click();
  await expect(browser.locator('.diag-alerts-split .px-badge.ok')).toBeVisible();
  await assertColor('.diag-alerts-split .px-badge.ok', ok, { pseudo: '::before' });

  await browser.locator('[data-dtab="ops"]').click();
  await expect(browser.locator('#ops-save-btn')).toBeVisible();
  await assertColor('#ops-save-btn', diagAccent);
  await assertColor('.px-switch.is-on', 'rgba(56, 189, 248, 0.14)');
  await assertColor('.px-switch.is-on', diagAccent, { property: 'borderTopColor' });
  await assertColor('.px-switch.is-on', diagAccent, { pseudo: '::after' });

  await browser.evaluate(() => { location.hash = '#v=im'; });
  await waitForModuleReady(browser, 'qq');
  await expect(browser.locator('.qq-deliv-item')).toHaveCount(2);
  await assertColor('#q-add-form .px-btn.accent', 'rgb(7, 187, 209)');
  await assertColor('.qq-pipeline-kicker .px-badge.err', danger, { pseudo: '::before' });
  await assertColor('.qq-pipe-node.is-err', 'rgba(255, 90, 54, 0.56)', { property: 'borderTopColor' });
  await assertColor('.qq-pipe-link.is-err', danger, { property: 'color', count: 2 });
  await assertColor('.qq-deliv-item:not(.is-err)', ok, { property: 'borderLeftColor' });
  await assertColor('.qq-deliv-item:not(.is-err) .p-pip', ok);
  await assertColor('.qq-deliv-item:not(.is-err) .px-badge.ok', ok, { pseudo: '::before' });
  await assertColor('.qq-deliv-item.is-err', danger, { property: 'borderLeftColor' });
  await assertColor('.qq-deliv-item.is-err .p-pip.red', danger);
  await assertColor('.qq-deliv-item.is-err .px-badge.err', danger, { pseudo: '::before' });

  const ghSettings = {
    intervalS: 60,
    mergeWindowS: 30,
    budgetPerHour: 60,
    filters: { requireLabels: [], excludeLabels: [], excludeSenders: [] },
  };
  await browser.route('**/admin/event-sources', async route => {
    await route.fulfill({
      status: 200,
      json: {
        sources: [{
          id: 'github',
          configured: true,
          paused: false,
          cursor: null,
          lastPollAt: null,
          settings: ghSettings,
          held: 0,
          budget: { used: 25, perHour: 60 },
          degraded: false,
          failures: 0,
          lastErrorCode: null,
        }],
        watch: { topic: false },
        runs: [],
        github: {
          connections: { configured: true, slug: 'demo', identities: [], installations: [] },
          configured: true,
          revision: 'r1',
          count: 2052,
          capacity: 5000,
          pendingCapacity: 200,
          value: { repositoryIds: [], selections: [], paused: false, settings: ghSettings },
          receipts: [],
        },
      },
    });
  });
  await browser.evaluate(() => { location.hash = '#v=events/sources'; });
  await waitForModuleReady(browser, 'events');
  await expect(browser.locator('[data-es-sel="gh"]')).toBeVisible();
  const ghCard = await browser.evaluate(() => {
    const card = document.querySelector('[data-es-sel="gh"]');
    const queue = card?.querySelector('.hw-chip');
    return {
      text: card?.textContent ?? '',
      queue: queue?.textContent ?? '',
      warn: Boolean(queue?.classList.contains('is-warn')),
    };
  });
  assert.match(ghCard.text, /25 \/ 60/);
  assert.doesNotMatch(ghCard.text, /2052 \/ 5000|\b200\b/);
  assert.equal(ghCard.queue, '合并队列 0');
  assert.equal(ghCard.warn, false);
  await assertNoOverflow(browser, 'desktop-1440-events-sources-gh');
  await browser.unrouteAll();
});
