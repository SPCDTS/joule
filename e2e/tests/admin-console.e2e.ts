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
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

async function waitForOwnerIdle(minMessages: number) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const view = await admin<{ messages: Array<{ text?: string }>; active?: number; queued?: number }>('/admin/threads/owner/chat');
    if ((view.messages?.length ?? 0) >= minMessages && !view.active && !view.queued) return view;
    await delay(120);
  }
  throw new Error('等待主人会话落库超时');
}

async function seedChatHistory() {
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
    body: JSON.stringify({ groupId: GROUP_ID, userId: 10000001, nickname: '群友1', mention: true, text: inboundMarker + '\n' + Array.from({ length: 6 }, (_, idx) => `群消息细节第 ${idx + 1} 行`).join('\n') }),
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
  const dims = await browser.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
  assert.ok(dims.scroll <= dims.inner, `${label} 横向溢出: scrollWidth=${dims.scroll} > innerWidth=${dims.inner}`);
}

async function waitForModuleReady(browser: Browser, modId: string) {
  await expect(async () => {
    assert.equal(await browser.evaluate(expected => document.body.classList.contains('in-module') && document.getElementById('module-stage')?.dataset.module === expected && Boolean(document.querySelector('#module-stage .m-title')?.textContent?.trim()), modId), true);
  }).toPass({ timeout: 10_000 });
}

async function assertChatAtBottom(browser: Browser, label: string) {
  await expect(async () => {
    const dims = await browser.evaluate(() => { const b = document.getElementById('chat-stream-box'); return b ? { st: b.scrollTop, ch: b.clientHeight, sh: b.scrollHeight } : null; });
    assert.ok(dims && dims.ch > 0 && dims.sh > dims.ch + 200 && dims.st > 150 && dims.st + dims.ch >= dims.sh - 4, `${label} 未贴底: ${JSON.stringify(dims)}`);
  }).toPass({ timeout: 10_000 });
}

async function setField(browser: Browser, selector: string, value: string, eventName: 'input' | 'change' = 'input') {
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

async function openDrawerFor(browser: Browser, selector: string) {
  await browser.evaluate((sel: string) => {
    const node = document.querySelector(sel);
    const drawer = node instanceof HTMLDetailsElement ? node : node?.closest('details');
    if (drawer && !drawer.open) drawer.open = true;
  }, selector);
}

async function submitForm(browser: Browser, selector: string) {
  await expect(browser.locator(selector)).toHaveCount(1);
  await openDrawerFor(browser, selector);
  await browser.evaluate((sel: string) => {
    const form = document.querySelector(sel);
    if (!(form instanceof HTMLFormElement)) throw new Error('missing form: ' + sel);
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  }, selector);
}

const clickWait = async (browser: Browser, sel: string, method: string, url: string | RegExp) => (await Promise.all([browser.waitForResponse({ method, url }), browser.locator(sel).click()]))[0];
const submitWait = async (browser: Browser, sel: string, method: string, url: string | RegExp) => (await Promise.all([browser.waitForResponse({ method, url }), submitForm(browser, sel)]))[0];
const controlVal = (browser: Browser, id: string) => browser.evaluate((elId: string) => {
  const el = document.getElementById(elId);
  return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement ? el.value : '';
}, id);

const stat = (count: number, p50: number, p95 = p50) => ({ count, windowCount: count, p50, p95, min: p50, max: p95, avg: p50 });
const zeroCommits = { committed: 0, unchanged: 0, skipped: 0, failed: 0, unknown: 0 };

function buildLayerfsDiagFixture(borrowed = false, epoch = 0) {
  return {
    container: 'running',
    storage: 'layerfs',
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
    layerfs: {
      configured: true, storeEpoch: epoch, ...(borrowed ? { borrowed: true } : {}), objects: epoch > 0 ? 0 : 3, bytes: epoch > 0 ? 0 : 2048, maxBytes: 1048576, truncated: false,
      lastColdStart: {
        startedAt: Date.UTC(2026, 11, 1, 2, 10), operation: 'exec', totalMs: 412, phases: { reset: 8, credentials: 6, mount: 310, execute: 52, commit: 36 },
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

test.beforeAll(async () => {
  await waitForDeploymentReady({ requireAuth: true });
  const schedule = await admin<{ id: string }>('/admin/schedules', 'POST', {
    name: '农历中秋', prompt: '祝节日快乐', conversation: 'owner',
    rule: { kind: 'lunar', freq: 'yearly', month: 8, day: 15, hour: 9, minute: 0, leap: 'skip' },
  });
  seededScheduleId = schedule.id;
  extraSandboxId = (await admin<{ id: string }>('/admin/threads/owner/workspace/resources', 'POST', { label: '代码审计', storage: 'scratch' })).id;

  const putNote = await request('/admin/threads/owner/workspace/file?key=' + encodeURIComponent(DEMO_NOTE_KEY), {
    method: 'PUT', headers: { ...authorization(), 'Content-Type': 'text/plain; charset=utf-8' }, body: '# 示例笔记\n持久文件正文',
  });
  assert.equal(putNote.status, 200);
  await putNote.arrayBuffer();
  await seedChatHistory();
});

test.afterAll(async () => {
  await Promise.allSettled([
    seededScheduleId ? admin(`/admin/schedules/${seededScheduleId}/delete`, 'POST', {}) : Promise.resolve(),
    extraSandboxId ? admin(`/admin/threads/owner/workspace/resources/${extraSandboxId}`, 'DELETE') : Promise.resolve(),
    request('/admin/threads/owner/workspace/file?key=' + encodeURIComponent(DEMO_NOTE_KEY), { method: 'DELETE', headers: authorization() }),
  ]);
});

test.setup('建立管理台全模块巡检会话', { sessions: ['console-admin'] }, async ({ app, browser, session }) => {
  await app.open('/admin/');
  await browser.locator('#login-token').fill(secrets.get('adminToken'));
  await clickWait(browser, '#login-form button', 'POST', '**/admin/session');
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
  assert.deepEqual(await browser.evaluate(() => [
    document.getElementById('login-form')?.hidden,
    document.getElementById('command-box')?.hidden,
    document.getElementById('env-pop')?.hidden,
    document.getElementById('commit')?.textContent,
  ]), [true, false, true, commit]);
  const commitWidth = await browser.evaluate(() => document.getElementById('commit')?.getBoundingClientRect().width ?? 0);
  assert.ok(commitWidth > 0 && commitWidth < 90, `commit 应裁剪至约 7ch 宽度，实际 ${commitWidth}`);
  await assertNoOverflow(browser, 'desktop-1440-hub');
  for (const hash of ['#v=im', '#v=qq']) {
    await browser.evaluate(h => { location.hash = h; }, hash);
    await waitForModuleReady(browser, 'qq');
    await expect(browser.locator('#module-stage .m-title')).toHaveText('IM');
    await browser.keyboard.press('Escape');
    await expect(async () => { assert.equal(await browser.evaluate(() => document.body.classList.contains('in-module')), false); }).toPass();
  }

  const hubModules: Array<[string, string]> = [
    ['#joule-wrap', 'chat'], ['.node[data-id="qq"] .pixel-obj', 'qq'], ['.node[data-id="model"] .pixel-obj', 'model'],
    ['.node[data-id="usage"] .pixel-obj', 'usage'], ['.node[data-id="memory"] .pixel-obj', 'memory'], ['.node[data-id="events"] .pixel-obj', 'events'],
    ['.node[data-id="cron"] .pixel-obj', 'cron'], ['.node[data-id="sandbox"] .pixel-obj', 'sandbox'], ['.node[data-id="mcp"] .pixel-obj', 'mcp'],
    ['.node[data-id="proposals"] .pixel-obj', 'proposals'], ['#core-status-pill', 'diag'],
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
      assert.equal(await browser.evaluate(() => { const el = document.querySelector('.chat-turn'); return el ? getComputedStyle(el).contentVisibility : ''; }), 'visible');
    }
    await assertNoOverflow(browser, `desktop-1440-${modId}`);
    const subtabs = subtabChecks[modId];
    if (subtabs) {
      for (const tab of subtabs[1]) {
        const tabLocator = browser.locator(`[${subtabs[0]}="${tab}"]`);
        await tabLocator.click();
        await expect(browser).toHaveClass(tabLocator, /is-on/);
        await assertNoOverflow(browser, `desktop-1440-${modId}-${tab}`);
      }
    }
    if (modId === 'cron') await expect(browser.locator('#module-stage')).toContainText('农历中秋');
    await browser.keyboard.press('Escape');
    await expect(async () => { assert.equal(await browser.evaluate(() => document.body.classList.contains('in-module')), false); }).toPass();
  }

  await browser.locator('#joule-wrap').click();
  await waitForModuleReady(browser, 'chat');
  await assertChatAtBottom(browser, '返回总览后重进会话');
  await browser.setViewport({ width: 1920, height: 1080 });
  await assertNoOverflow(browser, 'desktop-1920-chat');
  await browser.keyboard.press('Escape');
  await expect(async () => { assert.equal(await browser.evaluate(() => document.body.classList.contains('in-module')), false); }).toPass();
  await assertNoOverflow(browser, 'desktop-1920-hub');
  for (const width of [390, 320]) {
    await browser.setViewport({ width, height: 844 });
    await assertNoOverflow(browser, `mobile-${width}-hub`);
    for (const [hash, mod] of [['#v=chat', 'chat'], ['#v=diag/policy', 'diag'], ['#v=sandbox', 'sandbox']] as const) {
      await browser.evaluate(h => { location.hash = h; }, hash);
      await waitForModuleReady(browser, mod);
      await assertNoOverflow(browser, `mobile-${width}-${mod}`);
    }
    await browser.keyboard.press('Escape');
    await expect(async () => { assert.equal(await browser.evaluate(() => document.body.classList.contains('in-module')), false); }).toPass();
  }
  const runtimeErrors = await browser.evaluate(() => { const v = Reflect.get(window, '__e2eConsoleErrors'); return Array.isArray(v) ? v : []; });
  assert.deepEqual(runtimeErrors, []);
});

test('权限与配额落库、沙箱文件编辑/重命名失败保护、LayerFS 遥测重置及窄屏无溢出', { session: 'console-admin' }, async ({ app, browser }) => {
  const beforePolicy = await admin<{ revision: string; value: { owner: string[]; autonomous: string[]; external: string[] } }>('/admin/tool-policy');
  const hadAutoSubagent = beforePolicy.value.autonomous.includes('subagent');
  const beforeOps = await admin<{ revision: string; value: Record<string, unknown> }>('/admin/ops-settings');
  try {
    await browser.setViewport({ width: 1440, height: 960 });
    await app.open('/admin/#v=diag/policy');
    await waitForModuleReady(browser, 'diag');
    await expect(browser.locator('#pol-q')).toBeVisible();
    await browser.locator('#pol-q').fill('subagent');
    await browser.locator('[data-pol="auto:subagent"]').click();
    assert.equal((await clickWait(browser, '#pol-save', 'PUT', '**/admin/tool-policy')).status, 200);
    const updatedPolicy = await admin<{ value: { autonomous: string[] } }>('/admin/tool-policy');
    assert.equal(updatedPolicy.value.autonomous.includes('subagent'), !hadAutoSubagent);

    await app.open('/admin/#v=diag/ops');
    await waitForModuleReady(browser, 'diag');
    await expect(browser.locator('#module-stage')).toContainText('配额修订');
    const kaWasOn = await browser.evaluate(() => document.getElementById('ops-ka-tog')?.classList.contains('is-on') ?? false);
    if (!kaWasOn) await browser.locator('#ops-ka-tog').click();
    await browser.locator('#ops-pw-tog').click();
    await browser.locator('#ops-inline-commit-tog').click();
    await browser.locator('#ops-ka-idle').fill('12');
    await setField(browser, '#ops-scratch-inst', 'basic', 'change');
    assert.equal((await submitWait(browser, '#ops-set-form', 'PUT', '**/admin/ops-settings')).status, 200);
    const updatedOps = await admin<{ value: { sandbox?: { keepalive?: { idleMs?: number }; scratchInstance?: string } } }>('/admin/ops-settings');
    assert.equal(updatedOps.value.sandbox?.keepalive?.idleMs, 12 * 60_000);
    assert.equal(updatedOps.value.sandbox?.scratchInstance, 'basic');
  } finally {
    const latestPolicy = await admin<{ revision: string; value: { autonomous: string[] } }>('/admin/tool-policy');
    if (latestPolicy.value.autonomous.includes('subagent') !== hadAutoSubagent) {
      await admin('/admin/tool-policy', 'PUT', { value: beforePolicy.value, expected: latestPolicy.revision });
    }
    const latestOps = await admin<{ revision: string }>('/admin/ops-settings');
    await admin('/admin/ops-settings', 'PUT', { value: beforeOps.value, expected: latestOps.revision });
  }

  let borrowed = false, storeEpoch = 0, gcCalled = false, resetCalls = 0, deleteFileCalled = false;
  try {
    await browser.route('**/admin/threads/owner/workspace/file*', async route => {
      const url = new URL(route.request.url);
      if (route.request.method === 'PUT' && url.searchParams.get('key')?.includes('fail-rename')) return route.fulfill({ status: 500, json: { error: 'unavailable' } });
      if (route.request.method === 'DELETE') deleteFileCalled = true;
      await route.continue();
    });
    await browser.route('**/admin/threads/owner/workspace/gc*', async route => { gcCalled = true; await route.fulfill({ status: 200, json: { deleted: 1, freedBytes: 128 } }); });
    await browser.route('**/admin/threads/owner/workspace/reset-layerfs*', async route => {
      resetCalls += 1; storeEpoch += 1;
      await route.fulfill({ status: 200, json: { reset: true, previousStoreKey: 'a'.repeat(32), storeKey: 'b'.repeat(32), storeEpoch, deletedObjects: 3 } });
    });
    await browser.route('**/admin/threads/owner/workspace?*', async route => {
      if (new URL(route.request.url).searchParams.get('sandboxId') === extraSandboxId) return route.fulfill({ status: 200, json: buildLayerfsDiagFixture(borrowed, storeEpoch) });
      await route.continue();
    });

    await browser.goto('/admin/#v=sandbox');
    await waitForModuleReady(browser, 'sandbox');
    await expect(browser.locator('#module-stage')).toContainText('代码审计');
    await browser.locator(`[data-sb-file="${DEMO_NOTE_KEY}"]`).click();
    await expect(async () => { assert.ok((await controlVal(browser, 'sb-editor')).includes('示例笔记')); }).toPass();

    await browser.locator('#sb-editor').fill('# 示例笔记\n已保存新正文');
    await expect(browser.locator('.sb-editor-foot')).toContainText('未保存修改');
    assert.equal((await clickWait(browser, '#sb-save-file', 'PUT', '**/admin/threads/owner/workspace/file*')).status, 200);
    await expect(browser.locator('.sb-editor-foot')).toContainText('已同步');

    await browser.locator('#sb-rename-file').click();
    await expect(browser.locator('#sb-rename-input')).toBeVisible();
    await setField(browser, '#sb-rename-input', 'home/notes/fail-rename.md');
    await submitWait(browser, '#sb-rename-form', 'PUT', '**/admin/threads/owner/workspace/file*');
    assert.equal(deleteFileCalled, false);
    const checkOrig = await request('/admin/threads/owner/workspace/file?key=' + encodeURIComponent(DEMO_NOTE_KEY), { headers: authorization() });
    assert.match(await checkOrig.text(), /已保存新正文/);

    await browser.locator(`[data-ws="${extraSandboxId}"]`).click();
    for (const pillText of ['保温中', '冷启 25%', 'P50 380ms', '+45s']) await expect(browser.locator('.sb-lifecycle-pill')).toContainText(pillText);
    const diag = browser.locator('.sb-layerfs-diag');
    await expect(diag).toBeVisible();
    for (const snippet of ['实际提交 2', '无变更 2', '内联 exec+commit', 'daemon #102', 'byName 3 ms', 'storeOpen 5 ms', 'commitRpc(余) 12 ms', '最近冷启动失败', '子步骤 branch_get', 'Busy']) {
      await expect(diag).toContainText(snippet);
    }
    await assertNoOverflow(browser, 'desktop-1440-sandbox-layerfs');
    await browser.locator('#sb-gc').click();
    await browser.locator('#sb-gc').click();
    await expect(async () => { assert.equal(gcCalled, true); }).toPass();
    await browser.locator('#sb-reset-layerfs').click();
    await expect(browser.locator('.sb-reset-confirm')).toContainText('清空当前工作区 LayerFS 提交历史');
    await expect(browser.locator('.sb-reset-confirm')).toContainText('r2:// 持久文件');
    await browser.locator('#sb-reset-layerfs-cancel').click();
    await expect(browser.locator('.sb-reset-confirm')).toHaveCount(0);
    assert.equal(resetCalls, 0);
    await browser.locator('#sb-reset-layerfs').click();
    await browser.locator('#sb-reset-layerfs-confirm').click();
    await expect(async () => { assert.equal(resetCalls, 1); }).toPass();
    await expect(browser.locator('.sb-reset-confirm')).toHaveCount(0);
    borrowed = true;
    await browser.locator('[data-ws]').first().click();
    await browser.locator(`[data-ws="${extraSandboxId}"]`).click();
    await expect(browser.locator('.sb-layerfs-diag')).toBeVisible();
    await expect(browser.locator('#sb-reset-layerfs')).toHaveCount(0);

    for (const width of [390, 320]) {
      await browser.setViewport({ width, height: 844 });
      await assertNoOverflow(browser, `mobile-${width}-sandbox-layerfs`);
    }
  } finally {
    await browser.unrouteAll();
  }
});

test('跨通道消息贴底与上翻保持、子任务检视、轨迹异常筛选、归档分页、压缩状态栏与用量联动', { session: 'console-admin' }, async ({ app, browser }) => {
  try {
    await browser.setViewport({ width: 1440, height: 960 });
    await app.open('/admin/#v=chat');
    await waitForModuleReady(browser, 'chat');
    await expect(browser.locator('#chat-stream-box')).toContainText('演示群跨端消息-');
    await expect(browser.locator('.chat-src-badge.is-qq').first()).toHaveText('IM');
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
    await admin('/admin/threads/owner/chat', 'POST', { requestId: randomUUID(), text: livePushMarker + '\n' + '上翻后到达的实时消息\n'.repeat(4) });
    await expect(browser.locator(`.chat-turn .chat-message.assistant .chat-body:has-text("${livePushMarker}")`)).toBeVisible({ timeout: 30_000 });
    const scrollTopAfterPush = await browser.evaluate(() => document.getElementById('chat-stream-box')?.scrollTop ?? -1);
    assert.ok(Math.abs(scrollTopAfterPush - 180) <= 4, `用户上翻位置被实时推送覆盖: scrollTop=${scrollTopAfterPush}`);

    const subMarker = 'sub-' + randomUUID().slice(0, 8);
    await browser.locator('#chat-input').fill(`[e2e-sim:subagent:${subMarker}]`);
    await browser.locator('#chat-send').click();
    const subSpawnTurn = `.chat-turn:has(.chat-message.user .chat-body:has-text("${subMarker}"))`;
    await expect(browser.locator(`.chat-turn:has(.chat-body:has-text("[子 agent 完成]")) .chat-message.assistant[data-source="web"] .chat-body:has-text("子任务回报:${subMarker}")`)).toBeVisible({ timeout: 30_000 });

    await openDrawerFor(browser, '[data-sub-pick]');
    await browser.locator('[data-sub-pick]').first().click();
    await expect(browser.locator('#chat-back-parent')).toBeVisible();
    await browser.locator('#chat-back-parent').click();

    await browser.route('**/admin/threads/owner/trace*', async route => {
      const res = await route.fetch();
      const raw: unknown = await res.json();
      if (!isRecord(raw) || !Array.isArray(raw.observations)) return route.fulfill({ status: res.status, body: await res.text() });
      const unknownSpan = {
        id: 'tool-unk', kind: 'tool', actor: 'thread', turn: raw.turnId, inputId: 'web:1', label: 'bash', status: 'aborted',
        started: Date.now() - 200, ended: Date.now() - 100, input: null, output: null, cached: null, written: null, reasoning: null, cost: null,
        firstEvent: null, firstToken: null, alarmWait: null, callId: 'c-unk', calls: [], parentCall: '', dispatch: '',
        cancellation: { cancelScheduling: true, abortRequested: true, confirmation: 'unknown', stage: 'executing', status: 'abort_requested_unknown', mayHaveSideEffects: true, message: '结果未知，仍可能有副作用' },
      };
      await route.fulfill({ status: 200, json: { ...raw, failures: 1, observations: [...raw.observations, unknownSpan] } });
    });

    await browser.locator(`${subSpawnTurn} .chat-turn-link`).click();
    await expect(browser.locator('#trace-tree .execution-node').first()).toBeVisible();
    const allNodes = await browser.locator('#trace-tree .execution-node').count();
    await browser.locator('#trace-issues').click();
    await expect(browser.locator('#trace-tree .execution-node')).toHaveCount(1);
    assert.ok(allNodes > 1);
    await browser.locator('[data-trace-node="tool-unk"]').click();
    await expect(browser.locator('.trace-detail-pane')).toContainText('mayHaveSideEffects');
    await browser.locator('#trace-close').click();
    await expect(browser.locator('#trace-tree')).toHaveCount(0);

    await browser.route('**/admin/threads/owner/history*', async route => {
      const isSecond = new URL(route.request.url).searchParams.get('cursor') === 'cur-2';
      await route.fulfill({ status: 200, json: { entries: [{ id: isSecond ? 9 : 10, kind: 'pi.user', reset: false, messages: [{ role: 'user', text: isSecond ? '第二页归档记录' : '第一页归档记录' }] }], next: isSecond ? null : 'cur-2' } });
    });
    await browser.locator('#chat-history-btn').click();
    await browser.locator('#chat-history-panel summary:has-text("#10")').click();
    await expect(browser.locator('#chat-history-panel')).toContainText('第一页归档记录');
    await browser.locator('#chat-history-older').click();
    await browser.locator('#chat-history-panel summary:has-text("#9")').click();
    await expect(browser.locator('#chat-history-panel')).toContainText('第二页归档记录');
    await browser.locator('#chat-history-close').click();

    let compactMode: 'real' | 'compacting' | 'switch' | 'active' = 'compacting';
    await browser.route('**/admin/threads/owner/chat*', async route => {
      if (route.request.method !== 'GET' || compactMode === 'real') return route.continue();
      const res = await route.fetch();
      const raw: unknown = await res.json();
      const patch = compactMode === 'compacting' ? { compacting: true, switchCompacting: false, active: 0 }
        : compactMode === 'switch' ? { compacting: true, switchCompacting: true, active: 1 }
          : { compacting: false, switchCompacting: false, active: 1 };
      await route.fulfill({ status: 200, json: { ...(isRecord(raw) ? raw : {}), ...patch } });
    });

    assert.equal((await clickWait(browser, '#chat-compact', 'POST', '**/admin/threads/owner/compact')).status, 202);
    await expect(browser.locator('#chat-status-pill')).toContainText('压缩中');
    assert.equal(await browser.evaluate(() => { const b = document.getElementById('chat-compact'); return b instanceof HTMLButtonElement ? b.disabled : false; }), true);

    compactMode = 'switch';
    await app.open('/admin/?r=switch#v=chat');
    await waitForModuleReady(browser, 'chat');
    await expect(browser.locator('#chat-status-pill')).toContainText('切换模型压缩中');
    await expect(browser.locator('#chat-compact')).toContainText('切模型压缩中');

    compactMode = 'active';
    await app.open('/admin/?r=active#v=chat');
    await waitForModuleReady(browser, 'chat');
    await expect(browser.locator('#chat-status-pill')).toContainText('回复中');
    compactMode = 'real';

    let sawErrorFilter = false;
    let usageCase: 'real' | 'model-key' | 'unpriced' | 'mixed' | 'zero' = 'real';
    const usageModels = [
      { model: 'faux/test', requests: 1, inputTokens: 800, outputTokens: 200 },
      { model: 'other/test', requests: 1, inputTokens: 200, outputTokens: 50 },
      { model: '', requests: 1, inputTokens: 0, outputTokens: 0 },
    ];
    await browser.route(/\/admin\/usage(?:\?|$)/, async route => {
      if (usageCase === 'real') return route.continue();
      if (usageCase === 'model-key') {
        const key = new URL(route.request.url).searchParams.get('model');
        const matches = usageModels.filter(m => !key || m.model === key);
        return route.fulfill({ status: 200, json: { summary: { requests: matches.length, inputTokens: matches.reduce((s, m) => s + m.inputTokens, 0) }, models: matches, choices: ['faux/test', '', 'other/test', 'faux/test', 'extra/model'], series: [], bucket: 3600_000 } });
      }
      const summary = usageCase === 'unpriced' ? { requests: 1, costUsd: null, costMeasured: 0 } : usageCase === 'mixed' ? { requests: 2, costUsd: 0.12, costMeasured: 1 } : { requests: 1, costUsd: 0, costMeasured: 1 };
      const model = { model: 'pricing/test', inputTokens: 0, outputTokens: 0, ...summary };
      await route.fulfill({ status: 200, json: { summary, models: [model], series: [], choices: [model.model], bucket: 3600_000 } });
    });
    await browser.route(/\/admin\/requests(?:\/|\?|$)/, async route => {
      const url = new URL(route.request.url);
      if (usageCase === 'model-key') {
        if (url.pathname.startsWith('/admin/requests/')) return route.fulfill({ status: 200, json: { request: { id: url.pathname.split('/').pop() }, detailAvailable: false } });
        return route.fulfill({ status: 200, json: { requests: [{ id: 'one', startedAt: Date.now(), provider: 'faux', model: 'test' }, { id: 'two', startedAt: Date.now(), provider: 'other', model: 'other/test' }, { id: 'unknown', startedAt: Date.now(), provider: 'faux', model: '' }] } });
      }
      if (usageCase !== 'real') {
        const costs = usageCase === 'unpriced' ? [null] : usageCase === 'mixed' ? [null, 0.12] : [0.12];
        const rows = costs.map((costUsd, i) => ({ id: `req-${i}`, startedAt: Date.now(), provider: 'pricing', model: 'test', status: 'done', costUsd }));
        if (url.pathname.startsWith('/admin/requests/')) return route.fulfill({ status: 200, json: { request: rows[0], detailAvailable: false } });
        return route.fulfill({ status: 200, json: { requests: rows } });
      }
      if (url.pathname.startsWith('/admin/requests/')) {
        const res = await route.fetch();
        const raw: unknown = await res.json();
        if (isRecord(raw) && isRecord(raw.context)) return route.fulfill({ status: 200, json: { ...raw, context: { ...raw.context, messages: Array.from({ length: 45 }, (_, i) => ({ role: 'user', text: `快照消息 ${i}`, chars: 8, truncated: false })), messageCount: 45 } } });
        return route.fulfill({ status: res.status, body: await res.text() });
      }
      if (url.searchParams.get('status') === 'error') sawErrorFilter = true;
      await route.continue();
    });

    await browser.evaluate(() => { location.hash = '#v=usage'; });
    await waitForModuleReady(browser, 'usage');
    await expect(browser.locator('.u-wave-svg rect').first()).toBeVisible();
    await expect(browser.locator('.u-req-item').first()).toBeVisible();
    await openDrawerFor(browser, '#u-ctx-drawer');
    await expect(browser.locator('#u-ctx-more')).toBeVisible();
    await browser.locator('#u-ctx-more').click();
    await browser.locator('#u-err-only').click();
    await expect(async () => { assert.equal(sawErrorFilter, true); }).toPass();
    assert.equal(await browser.evaluate(() => document.querySelector<HTMLElement>('[data-port-dock="usage"]')?.dataset.boundClick), '1');
    await browser.locator('#u-err-only').click();
    await expect(browser.locator('[data-req-locate]').first()).toBeVisible();
    await browser.locator('[data-req-locate]').first().click();
    await waitForModuleReady(browser, 'chat');

    usageCase = 'model-key';
    await app.open('/admin/?r=umod#v=usage');
    await waitForModuleReady(browser, 'usage');
    await expect(browser.locator('[data-model-pick="faux/test"]')).toBeVisible();
    assert.deepEqual(await browser.evaluate(() => { const s = document.getElementById('u-f-model'); return s instanceof HTMLSelectElement ? [...s.options].map(o => o.value) : []; }), ['', 'faux/test', 'other/test', 'extra/model']);
    await clickWait(browser, '[data-model-pick="faux/test"]', 'GET', '**/admin/usage*');
    await expect(browser.locator('#u-in')).toHaveText('800');
    assert.deepEqual(await browser.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-req-id]')].map(e => e.dataset.reqId)), ['one']);
    await Promise.all([browser.waitForResponse({ method: 'GET', url: '**/admin/usage*' }), setField(browser, '#u-f-model', 'other/test', 'change')]);
    await expect(browser.locator('#u-in')).toHaveText('200');
    assert.deepEqual(await browser.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-req-id]')].map(e => e.dataset.reqId)), ['two']);

    for (const [mode, val, sub, hasUnpriced] of [['unpriced', '—', '未定价 · 1 个模型', true], ['mixed', '$0.12', '仅已定价 1/2 · 1 个模型', false], ['zero', '$0.00', '1 个模型', false]] as const) {
      usageCase = mode;
      await app.open(`/admin/?r=${mode}#v=usage`);
      await waitForModuleReady(browser, 'usage');
      await expect(browser.locator('.u-hero-metrics .fs-stat-big.amber')).toHaveText(val);
      await expect(browser.locator('.u-hero-metrics')).toContainText(sub);
      if (hasUnpriced) {
        await expect(browser.locator('.u-reader-card')).toContainText('未定价');
        assert.doesNotMatch(await browser.evaluate(() => document.querySelector('.u-reader-card')?.textContent ?? ''), /\$0\.00/);
      } else if (mode === 'zero') {
        assert.doesNotMatch(await browser.evaluate(() => document.querySelector('.u-reader-card')?.textContent ?? ''), /未定价/);
      }
    }
  } finally {
    await browser.unrouteAll();
  }
});

test('记忆 409 冲突提示与服务端分页、联系人增改、农历任务新建、提案审批与外部收件箱', { session: 'console-admin' }, async ({ app, browser }) => {
  const createdMemoryIds: string[] = [];
  let createdLunarOnceId = '';
  const tag = randomUUID().slice(0, 8);
  const seedMem = async (text: string) => {
    const row = await admin<{ id: string }>('/admin/mind/memories', 'POST', { domain: 'owner', visibility: 'owner_private', kind: 'fact', text });
    createdMemoryIds.push(row.id);
    return row.id;
  };
  try {
    for (let i = 1; i <= 11; i++) await seedMem(`分页记忆-${tag}-${String(i).padStart(2, '0')}`);
    const dupTargetText = `冲突基准-${tag}`;
    await seedMem(dupTargetText);
    const forgottenId = await seedMem(`待恢复冲突-${tag}`);
    await admin(`/admin/mind/memories/${forgottenId}`, 'DELETE');
    await delay(10);
    await seedMem(`待恢复冲突-${tag}`);

    const person1 = await admin<{ id: string }>('/admin/mind/people', 'POST', { displayName: '张三', relationship: '朋友', notes: '原画像备注', channel: 'qq', externalId: 'u-1' });
    await admin('/admin/skills/shop', 'PUT', { markdown: '---\nname: shop\ndescription: 购物助手\n---\n步骤' });

    let consolidateFail = true, skillCleared = false;
    const peopleCalls: Array<Record<string, unknown>> = [];
    await browser.route('**/admin/mind/consolidate', async route => {
      if (consolidateFail) return route.fulfill({ status: 500, json: { error: 'unavailable' } });
      await route.fulfill({ status: 200, json: { kind: 'consolidate', status: 'ok', dedup: 1, semantic: { status: 'consolidated', clusters: 1, candidates: 2, merged: 1, superseded: 1, forgotten: 2 }, profile: 'synthesized', ms: 20 } });
    });
    await browser.route(/\/admin\/skill-runtime(?:\/|\?|$)/, async route => {
      if (route.request.url.endsWith('/shop/state/clear')) { skillCleared = true; return route.fulfill({ status: 200, json: { skill: 'shop', cleared: true } }); }
      await route.fulfill({ status: 200, json: { skills: [{ skill: 'shop', description: '购物助手', enabled: true, state: { fileCount: 1, totalBytes: 120, files: [{ path: 'auth.json', bytes: 120 }] } }] } });
    });
    await browser.route('**/admin/mind/people', async route => {
      if (route.request.method === 'POST') {
        const parsed: unknown = JSON.parse(route.request.postData ?? '{}');
        if (isRecord(parsed)) peopleCalls.push(parsed);
      }
      await route.continue();
    });

    await browser.setViewport({ width: 1440, height: 960 });
    await app.open('/admin/#v=memory');
    await waitForModuleReady(browser, 'memory');
    await expect(browser.locator('#module-stage')).toContainText(`待恢复冲突-${tag}`);

    await browser.locator('#mem-edit-txt').fill(dupTargetText);
    await clickWait(browser, '#mem-edit-save', 'PUT', '**/admin/mind/memories/*');
    await expect(browser.locator('body')).toContainText('已存在相同内容的有效记忆');

    await browser.locator('#mem-pg-next').click();
    await expect(browser.locator('#module-stage')).toContainText(`分页记忆-${tag}-01`);

    await setField(browser, '#mem-st', 'forgotten', 'change');
    const restoreBtn = browser.locator(`[data-mem-tog="${forgottenId}"]`).first();
    await expect(restoreBtn).toBeVisible();
    await restoreBtn.click();
    await expect(browser.locator('body')).toContainText('已存在相同内容的有效记忆');

    await clickWait(browser, '#mem-consolidate', 'POST', '**/admin/mind/consolidate');
    consolidateFail = false;
    await Promise.all([
      browser.waitForResponse({ method: 'POST', url: '**/admin/mind/consolidate' }),
      browser.waitForResponse({ method: 'GET', url: '**/admin/mind/people' }),
      browser.locator('#mem-consolidate').click(),
    ]);
    await expect(browser.locator('body')).toContainText('精确去重 1 条');

    await browser.locator('[data-mtab="mind"]').click();
    await expect(browser.locator(`[data-person-id="${person1.id}"]`)).toContainText('原画像备注');
    await browser.locator(`[data-person-edit="${person1.id}"]`).click();
    await expect(browser.locator('#mp-cancel')).toBeVisible();
    await setField(browser, '#mp-rel', '同事');
    await setField(browser, '#mp-notes', '更新后的画像：偏好直接结论');
    await submitWait(browser, '#mind-people-add', 'POST', '**/admin/mind/people');
    await expect(browser.locator(`[data-person-id="${person1.id}"]`)).toContainText('更新后的画像：偏好直接结论');

    await setField(browser, '#mp-name', '李四');
    await setField(browser, '#mp-ext', 'qq:u-2');
    await submitWait(browser, '#mind-people-add', 'POST', '**/admin/mind/people');
    const createPersonCall = peopleCalls.find(c => c.displayName === '李四');
    assert.ok(createPersonCall);
    assert.equal('relationship' in createPersonCall, false);
    assert.equal('notes' in createPersonCall, false);

    await browser.locator('[data-mtab="skills"]').click();
    const clearSkillBtn = browser.locator('[data-sk-clr="shop"]').first();
    await expect(clearSkillBtn).toBeVisible();
    await clearSkillBtn.click();
    await expect(async () => { assert.equal(skillCleared, true); }).toPass();

    await browser.evaluate(() => { location.hash = '#v=cron'; });
    await waitForModuleReady(browser, 'cron');
    await expect(browser.locator('#module-stage')).toContainText('每年农历八月十五 09:00');
    await browser.locator(`[data-cron-edit="${seededScheduleId}"]`).click();
    await expect(browser.locator('#cron-cancel-edit')).toBeVisible();
    assert.equal(await controlVal(browser, 'cron-new-kind'), 'lunar_yearly');
    assert.equal(await controlVal(browser, 'cron-lunar-month'), '8');
    assert.equal(await controlVal(browser, 'cron-lunar-day'), '15');
    await browser.locator('#cron-cancel-edit').click();
    await expect(browser.locator('#cron-cancel-edit')).toHaveCount(0);
    await setField(browser, '#cron-new-kind', 'lunar_once', 'change');
    await expect(browser.locator('#cron-lunar-year')).toBeVisible();
    for (const [sel, val, ev] of [['#cron-new-name', '测试农历一次', 'input'], ['#cron-new-prompt', '新年提醒', 'input'], ['#cron-lunar-year', '2050', 'input'], ['#cron-lunar-month', '1', 'change'], ['#cron-lunar-day', '1', 'change'], ['#cron-new-time', '09:00', 'input']] as const) {
      await setField(browser, sel, val, ev);
    }
    await expect(browser.locator('#cron-preview')).toContainText('一次性农历 · 2050年正月初一 09:00');
    const cronPostRes = await submitWait(browser, '#cron-add-form', 'POST', '**/admin/schedules');
    assert.equal(cronPostRes.status, 201);
    const createdCron: unknown = await cronPostRes.json();
    if (isRecord(createdCron) && typeof createdCron.id === 'string') createdLunarOnceId = createdCron.id;
    let proposalStatus = 'pending', inboxAcked = false;
    const propId = '11111111-1111-4111-8111-111111111111', inboxId = '22222222-2222-4222-8222-222222222222';
    await browser.route(/\/admin\/proposals(?:\/|\?|$)/, async route => {
      if (route.request.method === 'POST') { proposalStatus = 'approved'; return route.fulfill({ status: 200, json: { id: propId, status: 'approved' } }); }
      await route.fulfill({ status: 200, json: { proposals: [{ id: propId, tier: 2, action: 'mail_send', summary: '发周报邮件', payloadJson: '{}', sourceThread: 'owner', status: proposalStatus, resultJson: null, createdAt: Date.now(), decidedAt: null }] } });
    });
    await browser.route(/\/admin\/mind\/inbox(?:\/|\?|$)/, async route => {
      if (route.request.method === 'POST') { inboxAcked = true; return route.fulfill({ status: 200, json: { id: inboxId, status: 'acked' } }); }
      await route.fulfill({ status: 200, json: { items: [{ id: inboxId, channel: 'email', sourceThread: 'owner', senderId: 'alice@example.test', senderLabel: 'Alice', summary: '周报确认', rawExcerpt: '请确认', status: inboxAcked ? 'acked' : 'unread', createdAt: Date.now(), updatedAt: Date.now() }] } });
    });
    await browser.evaluate(() => { location.hash = '#v=proposals'; });
    await waitForModuleReady(browser, 'proposals');
    await expect(browser.locator('#module-stage')).toContainText('发周报邮件');
    await browser.locator(`[data-p-act="approve:${propId}"]`).click();
    await expect(browser.locator('#module-stage')).toContainText('已批准');
    await browser.locator('[data-ptab="inbox"]').click();
    await browser.locator(`[data-ex-act="ack:${inboxId}"]`).click();
    await expect(async () => { assert.equal(inboxAcked, true); }).toPass();
  } finally {
    await browser.unrouteAll();
    await Promise.allSettled([
      ...createdMemoryIds.map(id => admin(`/admin/mind/memories/${id}`, 'DELETE')),
      createdLunarOnceId ? admin(`/admin/schedules/${createdLunarOnceId}/delete`, 'POST', {}) : Promise.resolve(),
      admin('/admin/skills/shop', 'DELETE'),
    ]);
  }
});

test('模型预设与推理强度、MCP 与 Cua Android ARC 真实增删改、事件源与邮箱交互', { session: 'console-admin' }, async ({ app, browser }) => {
  await browser.addInitScript(() => { window.open = () => null; });
  const modelPuts: Array<Record<string, unknown>> = [];
  const codexCalls: string[] = [];
  let subModel: Record<string, unknown> | undefined = { provider: 'openai-codex', id: 'gpt-6-astra', reasoningEffort: 'high' };
  let replyGuard = true;
  const providers = [
    { id: 'deepseek', name: 'DeepSeek', available: true, models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }, { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', efforts: ['low', 'medium', 'high'] }] },
    { id: 'openai-codex', name: 'ChatGPT 订阅', available: false, reason: 'reauth_required', models: [] },
  ];

  try {
    await browser.route(/\/admin\/model(?:\/|\?|$)/, async route => {
      const url = new URL(route.request.url);
      if (url.pathname === '/admin/model' && route.request.method === 'GET') {
        return route.fulfill({ status: 200, json: { revision: '0123456789abcdef', current: { provider: 'deepseek', id: 'deepseek-chat' }, ...(subModel ? { subagent: subModel } : {}), providers, codex: { status: 'reauth_required', loggedIn: false, needsReauth: true, hasCredential: true, accounts: [{ accountId: '11111111-1111-4111-8111-111111111111', email: 'owner@example.test', active: true }] } } });
      }
      if (url.pathname === '/admin/model' && route.request.method === 'PUT') {
        const parsed: unknown = JSON.parse(route.request.postData ?? '{}');
        if (isRecord(parsed)) { modelPuts.push(parsed); if ('subagentModel' in parsed) subModel = isRecord(parsed.subagentModel) ? parsed.subagentModel : undefined; }
        return route.fulfill({ status: 200, json: { revision: 'fedcba9876543210', current: { provider: 'deepseek', id: 'deepseek-chat' }, ...(subModel ? { subagent: subModel } : {}), providers, codex: { status: 'logged_out', loggedIn: false, needsReauth: false, hasCredential: true, accounts: [] } } });
      }
      if (url.pathname.startsWith('/admin/model/oauth/codex/')) {
        codexCalls.push(url.pathname);
        if (url.pathname.endsWith('/start')) return route.fulfill({ status: 200, json: { ticket: 'b'.repeat(43), expiresAt: Date.now() + 600_000 } });
        return route.fulfill({ status: 200, json: { revision: '2233445566778899', current: { provider: 'deepseek', id: 'deepseek-chat' }, providers, codex: { status: 'ready', loggedIn: true, needsReauth: false, hasCredential: true, accounts: [] } } });
      }
      await route.continue();
    });
    await browser.route('**/admin/settings', async route => {
      if (route.request.method === 'GET') {
        const base = { groupTrigger: 'mention_or_reply', allowGroups: [], allowUsers: [], extractNamespaces: [], replyGuard, model: { provider: 'deepseek', id: 'deepseek-chat' } };
        return route.fulfill({ status: 200, json: { revision: '0123456789abcdef', value: base, defaults: base } });
      }
      const parsed: unknown = JSON.parse(route.request.postData ?? '{}');
      if (isRecord(parsed) && isRecord(parsed.value)) { modelPuts.push(parsed); replyGuard = Boolean(parsed.value.replyGuard); }
      await route.fulfill({ status: 200, json: { revision: '1122334455667788', value: isRecord(parsed) ? parsed.value : {}, defaults: {}, applied: true } });
    });

    await browser.setViewport({ width: 1440, height: 960 });
    await app.open('/admin/#v=model');
    await waitForModuleReady(browser, 'model');
    await openDrawerFor(browser, '[data-m-preset="follow"]');
    await browser.locator('[data-m-preset="follow"]').click();
    await clickWait(browser, '#m-save', 'PUT', '**/admin/model');
    await expect(async () => { assert.equal(await controlVal(browser, 'm-sub-sel'), ''); }).toPass();
    assert.equal(modelPuts[0]?.subagentModel, null);
    assert.equal(modelPuts[0]?.backgroundModel, null);
    await setField(browser, '#m-sub-sel', 'deepseek/deepseek-reasoner', 'change');
    await expect(async () => { assert.equal(await browser.evaluate(() => { const s = document.getElementById('m-sub-eff'); return s instanceof HTMLSelectElement ? s.disabled : true; }), false); }).toPass();
    await setField(browser, '#m-sub-eff', 'medium', 'change');
    await clickWait(browser, '#m-save', 'PUT', '**/admin/model');
    assert.deepEqual(modelPuts[1]?.subagentModel, { provider: 'deepseek', id: 'deepseek-reasoner', reasoningEffort: 'medium' });
    await clickWait(browser, '#m-reply-guard', 'PUT', '**/admin/settings');
    assert.equal(replyGuard, false);
    await openDrawerFor(browser, '#m-codex-refresh');
    await clickWait(browser, '#m-codex-refresh', 'POST', '**/admin/model/oauth/codex/catalog');
    await openDrawerFor(browser, '#m-codex-oauth');
    await clickWait(browser, '#m-codex-oauth', 'POST', '**/admin/model/oauth/codex/start');
    assert.ok(codexCalls.includes('/admin/model/oauth/codex/catalog') && codexCalls.includes('/admin/model/oauth/codex/start'));
    await browser.unrouteAll();

    const mcpManageCalls: Array<Record<string, unknown>> = [];
    let mcpLoginCalled = false, arcOauthCalled = false;
    await browser.route('**/admin/mcp/manage', async route => {
      const parsed: unknown = JSON.parse(route.request.postData ?? '{}');
      if (isRecord(parsed)) mcpManageCalls.push(parsed);
      await route.continue();
    });
    await browser.route('**/admin/mcp/*/login-link', async route => { mcpLoginCalled = true; await route.fulfill({ status: 200, json: { url: 'https://mcp.example.test/oauth' } }); });
    await browser.route('**/admin/cua/pair', async route => route.fulfill({ status: 200, json: { ticket: 'pair-ticket', expires: Date.now() + 60_000, origin: 'https://agent.example' } }));
    await browser.route('**/admin/cua/android/devices/*/oauth/start', async route => { arcOauthCalled = true; await route.fulfill({ status: 200, json: { url: 'https://arc.example.test/oauth' } }); });
    await Promise.all([browser.waitForResponse({ method: 'GET', url: '**/admin/mcp/servers' }), app.open('/admin/?r=mcp#v=mcp')]);
    await waitForModuleReady(browser, 'mcp');
    await expect(browser.locator('#mcp-new-id')).toBeVisible();
    await delay(80);
    for (const [id, auth, url, scope, waitSel] of [
      ['docs', 'none', 'https://docs.example.test/mcp', '', '[data-mcp-tog="docs"]'],
      ['scoped-oauth', 'oauth', 'https://oauth.example.test/mcp', 'read write', '[data-mcp-oauth="scoped-oauth"]'],
      ['edge-ws', 'reverse-websocket', '', '', '[data-mcp-tog="edge-ws"]'],
    ] as const) {
      await setField(browser, '#mcp-new-id', id);
      await setField(browser, '#mcp-new-auth', auth, 'change');
      await setField(browser, '#mcp-new-url', url);
      if (scope) await setField(browser, '#mcp-new-scope', scope);
      await submitWait(browser, '#mcp-add-form', 'POST', '**/admin/mcp/manage');
      await expect(browser.locator(waitSel)).toBeVisible();
    }
    assert.ok(mcpManageCalls.some(c => isRecord(c.server) && c.server.id === 'docs' && c.server.auth === 'none'));
    assert.ok(mcpManageCalls.some(c => isRecord(c.server) && c.server.id === 'scoped-oauth' && c.server.scope === 'read write'));
    assert.ok(mcpManageCalls.some(c => isRecord(c.server) && c.server.id === 'edge-ws' && c.server.transport === 'reverse-websocket'));

    await browser.locator('[data-mcp-oauth="scoped-oauth"]').click();
    await expect(async () => { assert.equal(mcpLoginCalled, true); }).toPass();
    const togRes = await clickWait(browser, '[data-mcp-tog="docs"]', 'POST', '**/admin/mcp/manage');
    assert.equal(togRes.status, 400);
    assert.ok(mcpManageCalls.some(c => c.action === 'activate'));
    await expect(browser.locator('body')).toContainText('probe_required');

    await browser.locator('[data-mcptab="cua"]').click();
    await setField(browser, '#cua-setup-token', 'a'.repeat(32));
    await submitWait(browser, '#cua-setup-form', 'PUT', '**/admin/cua/setup');
    await browser.locator('#cua-pair-btn').click();
    await expect(browser.locator('[data-pc-plat]')).toBeVisible();
    await setField(browser, '[data-pc-plat]', 'win', 'change');
    await expect(browser.locator('.mcp-cmd-box')).toContainText('-Origin');
    await expect(browser.locator('.mcp-cmd-box')).toContainText('-Ticket');
    await setField(browser, '#arc-in-id', 'pixel-9');
    await setField(browser, '#arc-in-name', 'Pixel 9');
    await setField(browser, '#arc-in-url', 'https://pixel9.example.test/mcp');
    await setField(browser, '#arc-in-auth', 'oauth', 'change');
    await setField(browser, '#arc-in-scope', 'device:read');
    await submitWait(browser, '#cua-arc-form', 'PUT', '**/admin/cua/android/devices');
    await expect(browser.locator('[data-cua-sel="android:pixel-9"]')).toBeVisible();
    await browser.locator('[data-cua-sel="android:pixel-9"]').click();
    await browser.locator('[data-cua-oauth="android:pixel-9"]').click();
    await expect(async () => { assert.equal(arcOauthCalled, true); }).toPass();
    await browser.locator('[data-cua-edit="android:pixel-9"]').click();
    await expect(browser.locator('#cua-arc-cancel')).toBeVisible();
    await browser.locator('#arc-in-url').fill('https://pixel9-v2.example.test/mcp');
    assert.equal((await clickWait(browser, '#cua-arc-form button[type="submit"]', 'PUT', '**/admin/cua/android/devices')).status, 200);
    await expect(browser.locator('#cua-arc-cancel')).toHaveCount(0);
    await browser.locator('[data-ren-open="android:pixel-9"]').click();
    await browser.locator('[data-ren-in="android:pixel-9"]').fill('新像素');
    await clickWait(browser, '[data-ren-save="android:pixel-9"]', 'PUT', '**/admin/cua/name');
    await expect(browser.locator('#module-stage')).toContainText('新像素');
    await browser.locator('[data-ren-open="android:pixel-9"]').click();
    await browser.locator('[data-ren-in="android:pixel-9"]').fill('');
    await clickWait(browser, '[data-ren-save="android:pixel-9"]', 'PUT', '**/admin/cua/name');
    await expect(browser.locator('[data-ren-in="android:pixel-9"]')).toHaveCount(0);
    await browser.locator('[data-cua-del="android:pixel-9"]').click();
    assert.equal((await clickWait(browser, '[data-cua-del="android:pixel-9"]', 'DELETE', '**/admin/cua/android/devices/*')).status, 200);

    for (const id of ['docs', 'scoped-oauth', 'edge-ws']) await admin('/admin/mcp/manage', 'POST', { action: 'delete', id }).catch(() => {});
    await browser.unrouteAll();

    const ghFilters = { requireLabels: ['bug'], excludeLabels: ['wontfix'], excludeSenders: ['renovate'] };
    const ghSource = {
      id: 'github', configured: true, paused: false, cursor: null, lastPollAt: null, held: 0,
      budget: { used: 25, perHour: 60 }, degraded: false, failures: 0, lastErrorCode: null,
      settings: { intervalS: 300, mergeWindowS: 60, budgetPerHour: 60, filters: ghFilters },
    };
    const evCalls: Array<{ method: string; path: string; body?: unknown }> = [];
    let createdBox = '';
    const msgId = 'a'.repeat(64);
    const stdSrc = (id: string, cursor: string | boolean, reqLbls: string[] = []) => ({
      id, paused: false, degraded: false, configured: true, cursor, lastPollAt: Date.now(),
      budget: { used: 0, perHour: 20 }, held: 0, settings: { intervalS: 300, mergeWindowS: 60, budgetPerHour: 20, filters: { requireLabels: reqLbls, excludeLabels: [], excludeSenders: [] } },
    });

    await browser.route(/\/admin\/event-sources(?:\/|\?|$)/, async route => {
      const url = new URL(route.request.url);
      if (url.pathname === '/admin/event-sources/gmail/settings' && route.request.method === 'PUT') {
        evCalls.push({ method: 'PUT', path: url.pathname });
        return route.fulfill({ status: 200, json: { ok: true } });
      }
      const now = Date.now();
      await route.fulfill({
        status: 200,
        json: {
          sources: [stdSrc('gmail', '100', ['INBOX']), stdSrc('outlook', true), ghSource], watch: { topic: 'projects/p/topics/t', expiration: now + 3600_000 }, outlook: { address: 'me@example.test', reauth: false },
          github: {
            configured: true, revision: '1', count: 2052, capacity: 5000, pendingCapacity: 200,
            value: { repositoryIds: [{ installationId: 456, repositoryId: 42 }], selections: ['issues'], rules: [{ event: 'push', actions: '*' }], commentFilters: { excludeConnectedUser: true, ignoreBots: false }, paused: false, settings: { intervalS: 300, mergeWindowS: 60, budgetPerHour: 20, filters: ghFilters } },
            connections: { slug: 'test-app', installations: [{ installationId: 456, user: { id: 7, login: 'owner' }, repositories: [{ id: 42, name: 'SPCDTS/joule' }] }], identities: [{ id: 7, login: 'owner' }] },
            receipts: [{ delivery_id: 'del-01', received_at: now, repository: 'SPCDTS/joule', event: 'push', action: '', state: 'done', reason: null, outcome: 'silent' }],
          },
          runs: [{ source: 'outlook', status: 'silent', deliveredAt: now, events: 1, endedAt: now + 1000 }],
        },
      });
    });
    await browser.route('**/admin/github/**', async route => { evCalls.push({ method: route.request.method, path: new URL(route.request.url).pathname, body: route.request.postData ? JSON.parse(route.request.postData) : undefined }); await route.fulfill({ status: 200, json: { ok: true } }); });
    await browser.route('**/admin/outlook/start', async route => { evCalls.push({ method: route.request.method, path: '/admin/outlook/start' }); await route.fulfill({ status: 200, json: { url: 'https://auth.example.test/outlook?state=st1' } }); });
    await browser.route('**/admin/mailboxes', async route => {
      if (route.request.method === 'POST') {
        const parsed: unknown = JSON.parse(route.request.postData ?? '{}');
        createdBox = `${isRecord(parsed) && typeof parsed.local === 'string' ? parsed.local : 'joule'}@mail.example.test`;
        evCalls.push({ method: 'POST', path: '/admin/mailboxes', body: parsed });
        return route.fulfill({ status: 200, json: { address: createdBox } });
      }
      await route.fulfill({ status: 200, json: { domain: 'mail.example.test', configured: true, addresses: createdBox ? [createdBox] : ['bot@mail.example.test'] } });
    });
    await browser.route('**/admin/mail/**', async route => {
      const url = new URL(route.request.url);
      if (url.pathname === '/admin/mail/send') { evCalls.push({ method: 'POST', path: url.pathname, body: JSON.parse(route.request.postData ?? '{}') }); return route.fulfill({ status: 200, json: { id: 'b'.repeat(64), status: 'sent' } }); }
      if (url.pathname === `/admin/mail/messages/${msgId}`) return route.fulfill({ status: 200, json: { message: { id: msgId, at: Date.now(), status: 'received', sender: 'alice@example.test', recipient: 'bot@mail.example.test', replyTo: 'alice@example.test', subject: '测试邮件' }, text: '正文', attachments: ['spec.pdf'] } });
      await route.fulfill({ status: 200, json: { messages: [{ id: msgId, at: Date.now(), status: 'received', sender: 'alice@example.test', recipient: 'bot@mail.example.test', subject: '测试邮件' }], next: null } });
    });
    await app.open('/admin/#v=events/sources');
    await waitForModuleReady(browser, 'events');
    await expect(browser.locator('[data-es-sel="gh"]')).toContainText('25 / 60');
    assert.doesNotMatch(await browser.evaluate(() => document.querySelector('[data-es-sel="gh"]')?.textContent ?? ''), /2052 \/ 5000|\b200\b/);
    await expect(browser.locator('[data-es-sel="gh"] .hw-chip')).toHaveText('合并队列 0');
    Object.assign(ghSource, { held: 2, degraded: true, failures: 3, lastErrorCode: 'github_rate_limited' });
    await app.open('/admin/?r=ev2#v=events/sources');
    await waitForModuleReady(browser, 'events');
    await expect(browser.locator('[data-es-sel="gh"] .hw-chip.is-warn')).toHaveText('合并队列 2');
    await expect(browser.locator('[data-es-sel="gh"]')).toContainText('github_rate_limited');

    await browser.locator('[data-es-sel="gh"]').click();
    await openDrawerFor(browser, '#ev-gh-drawer');
    await clickWait(browser, '#ev-gh-cap-refresh', 'POST', '**/admin/github/capabilities/refresh');
    await browser.locator('[data-gh-rule="issues"]').click();
    await Promise.all([browser.waitForResponse({ method: 'PUT', url: '**/admin/github/config' }), browser.waitForResponse({ method: 'GET', url: '**/admin/event-sources*' }), submitForm(browser, '#ev-gh-cfg-form')]);
    const cfgPut = evCalls.filter(c => c.path === '/admin/github/config' && c.method === 'PUT').at(-1);
    assert.ok(cfgPut && isRecord(cfgPut.body) && isRecord(cfgPut.body.value) && isRecord(cfgPut.body.value.settings));
    assert.deepEqual(cfgPut.body.value.settings.filters, ghFilters);
    await browser.locator('[data-es-sel="gmail"]').click();
    await submitWait(browser, '#ev-src-settings-form', 'PUT', '**/admin/event-sources/gmail/settings');
    await browser.locator('[data-es-sel="outlook"]').click();
    await clickWait(browser, '#ev-outlook-auth', 'POST', '**/admin/outlook/start');
    await browser.locator('[data-etab="mail"]').click();
    await expect(browser.locator('#module-stage')).toContainText('spec.pdf');
    await setField(browser, '#mail-new-local', 'joule');
    await Promise.all([browser.waitForResponse({ method: 'POST', url: '**/admin/mailboxes' }), browser.waitForResponse({ method: 'GET', url: '**/admin/mail/messages*' }), submitForm(browser, '#mail-mb-create')]);
    await expect(browser.locator('#mail-reply-btn')).toBeVisible();
    await browser.locator('#mail-reply-btn').click();
    await setField(browser, '#mail-to', 'alice@example.test');
    await setField(browser, '#mail-body', '收到');
    await submitWait(browser, '#mail-send-form', 'POST', '**/admin/mail/send');
    assert.ok(evCalls.some(c => c.path === '/admin/mail/send' && isRecord(c.body) && c.body.replyToId === msgId));
  } finally {
    await browser.unrouteAll();
  }
});

test('降级态下故障主题色与就绪健康态指示色解耦', { session: 'console-admin' }, async ({ app, browser }) => {
  try {
    await browser.route('**/admin/health', async route => {
      const res = await route.fetch();
      const raw: unknown = await res.json();
      const base = isRecord(raw) ? raw : {};
      const comps = isRecord(base.components) ? base.components : {};
      await route.fulfill({ status: 200, json: { ...base, overall: 'degraded', commit, components: { ...comps, worker: 'ready', bridge: 'degraded', model: 'ready', requests: 'ready', r2: 'ready', events: 'ready', schedule: 'ready', sandbox: 'ready', mcp: 'degraded' } } });
    });
    await browser.route('**/admin/overview', async route => {
      const res = await route.fetch();
      const raw: unknown = await res.json();
      await route.fulfill({ status: 200, json: { ...(isRecord(raw) ? raw : {}), commit, bridge: { connected: false, selfId: '10001', ignored: 0 } } });
    });
    await browser.route('**/admin/alerts*', async route => route.fulfill({ status: 200, json: { alerts: [] } }));
    await browser.route('**/admin/deliveries*', async route => route.fulfill({ status: 200, json: { deliveries: [{ id: 'delivery-ok', state: 'sent', messageId: '42', createdAt: Date.now() }, { id: 'delivery-failed', state: 'failed', error: 'IM 断线', createdAt: Date.now() }] } }));
    await browser.setViewport({ width: 1440, height: 960 });
    await app.open('/admin/');
    await expect(browser.locator('body.degraded #core-status-text')).toHaveText('7/9 · IM');
    const danger = 'rgb(255, 90, 54)', diagAccent = 'rgb(56, 189, 248)';
    const assertColor = async (selector: string, expected: string, options: { property?: string; pseudo?: string | null; count?: number } = {}) => {
      const property = options.property ?? 'backgroundColor', pseudo = options.pseudo ?? null;
      const colors = await browser.evaluate((arg: { sel: string; prop: string; part: string | null }) => Array.from(document.querySelectorAll(arg.sel), el => String(Reflect.get(getComputedStyle(el, arg.part), arg.prop) ?? '')), { sel: selector, prop: property, part: pseudo });
      assert.ok(colors.length > 0, selector);
      if (options.count !== undefined) assert.equal(colors.length, options.count, selector);
      for (const color of colors) assert.equal(color, expected, `${selector}${pseudo ?? ''} ${property}`);
    };
    await browser.locator('#core-status-pill').click();
    await waitForModuleReady(browser, 'diag');
    await assertColor('.diag-beacon.is-err', danger, { count: 2 });
    const ok = await browser.evaluate(() => { const el = document.querySelector('.diag-beacon.is-ok'); return el ? getComputedStyle(el).backgroundColor : ''; });
    assert.ok(ok !== '' && ok !== danger, 'IM 降级时就绪组件不应显示故障红色');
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
  } finally {
    await browser.unrouteAll();
  }
});
