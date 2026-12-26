import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from '@e2e-dev/web';
import { expect, secrets } from 'e2e';
import {
  admin, assertChatAtBottom, assertNoOverflow, authorization, buildLayerfsDiagFixture, clearRoutes, clickWait, controlVal,
  isRecord, openDrawerFor, request, seedConsoleChatHistory, setField, submitForm, submitWait, waitForDeploymentReady, waitForModuleReady,
} from '../support.ts';
import { commit } from '../target.mjs';

const GROUP_ID = 200000001;
const DEMO_NOTE_KEY = 'home/notes/demo.md';
let seededScheduleId = '';
let extraSandboxId = '';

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
  await seedConsoleChatHistory(GROUP_ID);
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
    document.getElementById('login-form')?.hidden, document.getElementById('command-box')?.hidden,
    document.getElementById('env-pop')?.hidden, document.getElementById('commit')?.textContent,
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
  const hubPorts: Record<string, string> = {
    chat: 'top-right', qq: 'bottom-right', model: 'bottom-center', usage: 'top-right', memory: 'bottom-left',
    events: 'left-center', cron: 'top-left', sandbox: 'top-left', mcp: 'top-right', proposals: 'right-center', diag: 'bottom-center',
  };
  const subtabChecks: Record<string, [string, string[]]> = {
    memory: ['data-mtab', ['entries', 'mind', 'skills', 'threads']],
    events: ['data-etab', ['sources', 'mail', 'audit']],
    mcp: ['data-mcptab', ['servers', 'cua', 'cf']],
    proposals: ['data-ptab', ['proposals', 'inbox']],
    diag: ['data-dtab', ['health', 'policy', 'alerts', 'ops']],
  };

  for (const [trigger, modId] of hubModules) {
    await browser.locator(trigger).click();
    await waitForModuleReady(browser, modId);
    await expect(browser.locator(`#module-stage[data-port="${hubPorts[modId]}"]`)).toHaveCount(1);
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
  const mobileModules: Array<[string, string]> = [['#v=chat', 'chat'], ['#v=diag/policy', 'diag'], ['#v=sandbox', 'sandbox']];
  for (const width of [390, 320]) {
    await browser.setViewport({ width, height: 844 });
    await assertNoOverflow(browser, `mobile-${width}-hub`);
    for (const [hash, mod] of mobileModules) {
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

test('事件源和提案沿水平中线展开与收起，桌面正文避让停靠区，移动端保留角位', { session: 'console-admin' }, async ({ app, browser }) => {
  await browser.emulateMedia({ reducedMotion: 'no-preference' });
  await browser.setViewport({ width: 1457, height: 839 });
  await app.open('/admin/');
  await expect(browser.locator('#logout')).toBeVisible();
  for (const [id, port, arrow, close] of [
    ['events', 'left-center', '←', '#joule-dock-badge'],
    ['proposals', 'right-center', '→', '[data-port-dock="proposals"]'],
  ]) {
    await browser.evaluate(id => {
      const motion = { opening: 0, closing: 0, maxDrift: 0, maxScroll: 0, worst: '' };
      Reflect.set(window, '__dockMotion', motion);
      const viewport = document.getElementById('viewport')!;
      const stage = document.getElementById('module-stage')!;
      const node = document.querySelector(`.node[data-id="${id}"] .obj-stage`)!;
      const joule = document.getElementById('joule-wrap')!;
      const sample = () => {
        const dock = stage.querySelector('[data-port-dock]');
        const scale = stage.getBoundingClientRect().width / stage.offsetWidth;
        motion.maxScroll = Math.max(motion.maxScroll, Math.abs(viewport.scrollLeft), Math.abs(viewport.scrollTop));
        if (dock && scale > 0.24 && scale < 0.995) {
          for (const [name, el] of [['joule', joule], ['node', node], ['stage', stage], ['dock', dock]] as const) {
            const rect = el.getBoundingClientRect();
            const drift = Math.abs(rect.top + rect.height / 2 - innerHeight / 2);
            if (drift > motion.maxDrift) {
              motion.maxDrift = drift;
              motion.worst = JSON.stringify({
                name, phase: document.body.classList.contains('in-module') ? 'open' : 'close',
                top: rect.top, h: rect.height, ih: innerHeight, scale, port: stage.dataset.port,
                dockTop: (dock as HTMLElement).style.top, vpScroll: [viewport.scrollLeft, viewport.scrollTop],
              });
            }
          }
          motion[document.body.classList.contains('in-module') ? 'opening' : 'closing']++;
        } else if (!dock && (motion.opening || motion.closing)) return;
        requestAnimationFrame(sample);
      };
      return requestAnimationFrame(sample);
    }, id);
    await browser.locator(`.node[data-id="${id}"] .pixel-obj`).click();
    await expect(browser.locator(`#module-stage[data-port="${port}"]`)).toHaveCount(1);
    await expect(browser.locator('#joule-dock-arrow')).toHaveText(arrow);
    await expect(async () => {
      assert.equal(await browser.evaluate(() => document.getElementById('module-stage')!.style.transform), '');
    }).toPass();
    for (const [width, height] of [[1457, 839], [1024, 720]]) {
      await browser.setViewport({ width, height });
      const gaps = await browser.evaluate(async left => {
        await new Promise(requestAnimationFrame);
        const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
        const body = rect('#module-stage > .m-body');
        const head = rect('#module-stage > .m-head');
        const foot = rect('#module-stage > .stage-joule-foot');
        return [rect('#joule-wrap'), rect('[data-port-dock]')].map(box => ({
          drift: Math.abs(box.top + box.height / 2 - innerHeight / 2),
          body: left ? body.left - box.right : box.left - body.right,
          head: box.top - head.bottom, foot: foot.top - box.bottom,
        }));
      }, port === 'left-center');
      for (const gap of gaps) {
        assert.ok(gap.drift <= 40 && Math.min(gap.body, gap.head, gap.foot) >= 0, `${id} ${width} ${JSON.stringify(gap)}`);
      }
    }
    await browser.setViewport({ width: 1457, height: 839 });
    await browser.evaluate(() => new Promise(requestAnimationFrame));
    await browser.locator(close).click();
    await expect(browser.locator('body:not(.in-module) #module-stage:not([data-module])')).toHaveCount(1);
    const motion = await browser.evaluate(() => Reflect.get(window, '__dockMotion'));
    assert.ok(motion.opening && motion.closing && motion.maxDrift <= 40 && motion.maxScroll === 0, `${id} ${JSON.stringify(motion)}`);
  }
  await browser.setViewport({ width: 390, height: 844 });
  for (const [id, port] of [['events', 'top-right'], ['proposals', 'top-left']]) {
    await browser.locator(`.node[data-id="${id}"] .pixel-obj`).click();
    await expect(browser.locator(`#module-stage[data-port="${port}"]`)).toHaveCount(1);
    await browser.locator(`[data-port-dock="${id}"]`).click();
    await expect(browser.locator('body:not(.in-module) #module-stage:not([data-module])')).toHaveCount(1);
  }
});

test('权限与配额落库、沙箱文件编辑/重命名失败保护、LayerFS 模式切换与遥测重置及窄屏无溢出', { session: 'console-admin' }, async ({ app, browser }) => {
  const beforePolicy = await admin<{ revision: string; value: { background: string[]; external: string[] } }>('/admin/tool-policy');
  const hadBgSubagent = beforePolicy.value.background.includes('subagent');
  const beforeOps = await admin<{ revision: string; value: Record<string, unknown> }>('/admin/ops-settings');
  try {
    await browser.setViewport({ width: 1440, height: 960 });
    await app.open('/admin/#v=diag/policy');
    await waitForModuleReady(browser, 'diag');
    await expect(browser.locator('#pol-q')).toBeVisible();
    await browser.locator('#pol-q').fill('subagent');
    await browser.locator('[data-pol="bg"][data-pol-id="subagent"]').click();
    assert.equal((await clickWait(browser, '#pol-save', 'PUT', '**/admin/tool-policy')).status, 200);
    const updatedPolicy = await admin<{ value: { background: string[] } }>('/admin/tool-policy');
    assert.equal(updatedPolicy.value.background.includes('subagent'), !hadBgSubagent);

    await app.open('/admin/#v=diag/ops');
    await waitForModuleReady(browser, 'diag');
    await expect(browser.locator('#module-stage')).toContainText('配额修订');
    const [kaWasOn, pwWasOn, icWasOn] = await browser.evaluate(() => [
      document.getElementById('ops-ka-tog')?.classList.contains('is-on') ?? false,
      document.getElementById('ops-pw-tog')?.classList.contains('is-on') ?? false,
      document.getElementById('ops-inline-commit-tog')?.classList.contains('is-on') ?? false,
    ]);
    await browser.locator('#ops-ka-tog').click();
    await browser.locator('#ops-pw-tog').click();
    await browser.locator('#ops-inline-commit-tog').click();
    await browser.locator('#ops-ka-idle').fill('12');
    await setField(browser, '#ops-scratch-inst', 'basic', 'change');
    assert.equal((await submitWait(browser, '#ops-set-form', 'PUT', '**/admin/ops-settings')).status, 200);
    const updatedOps = await admin<{ value: { sandbox?: { keepalive?: { enabled?: boolean; idleMs?: number }; prewarm?: { enabled?: boolean }; inlineCommit?: boolean; scratchInstance?: string } } }>('/admin/ops-settings');
    assert.equal(updatedOps.value.sandbox?.keepalive?.enabled, !kaWasOn);
    assert.equal(updatedOps.value.sandbox?.keepalive?.idleMs, 12 * 60_000);
    assert.equal(updatedOps.value.sandbox?.prewarm?.enabled, !pwWasOn);
    assert.equal(updatedOps.value.sandbox?.inlineCommit, !icWasOn);
    assert.equal(updatedOps.value.sandbox?.scratchInstance, 'basic');
  } finally {
    const latestPolicy = await admin<{ revision: string; value: { background: string[] } }>('/admin/tool-policy');
    if (latestPolicy.value.background.includes('subagent') !== hadBgSubagent) {
      await admin('/admin/tool-policy', 'PUT', { value: beforePolicy.value, expected: latestPolicy.revision });
    }
    const latestOps = await admin<{ revision: string }>('/admin/ops-settings');
    await admin('/admin/ops-settings', 'PUT', { value: beforeOps.value, expected: latestOps.revision });
  }

  let borrowed = false, storeEpoch = 0, gcCalled = false, resetCalls = 0, deleteFileCalled = false;
  let extraStorage: 'scratch' | 'layerfs' = 'scratch';
  const storagePuts: Array<{ sandboxId: string | null; storage: unknown }> = [];
  try {
    await browser.route('**/admin/threads/owner/workspace/file*', async route => {
      const url = new URL(route.request.url);
      if (route.request.method === 'PUT' && url.searchParams.get('key')?.includes('fail-rename')) return route.fulfill({ status: 500, json: { error: 'unavailable' } });
      if (route.request.method === 'DELETE') deleteFileCalled = true;
      await route.continue();
    });
    await browser.route('**/admin/threads/owner/workspace/storage*', async route => {
      const url = new URL(route.request.url), parsed: unknown = JSON.parse(route.request.postData ?? '{}');
      const next = isRecord(parsed) && parsed.storage === 'layerfs' ? 'layerfs' : 'scratch';
      storagePuts.push({ sandboxId: url.searchParams.get('sandboxId'), storage: isRecord(parsed) ? parsed.storage : undefined });
      if (url.searchParams.get('sandboxId') === extraSandboxId) extraStorage = next;
      await route.fulfill({ status: 200, json: { storage: next } });
    });
    await browser.route('**/admin/threads/owner/workspace/gc*', async route => { gcCalled = true; await route.fulfill({ status: 200, json: { deleted: 1, freedBytes: 128 } }); });
    await browser.route('**/admin/threads/owner/workspace/reset-layerfs*', async route => {
      resetCalls += 1; storeEpoch += 1;
      await route.fulfill({ status: 200, json: { reset: true, previousStoreKey: 'a'.repeat(32), storeKey: 'b'.repeat(32), storeEpoch, deletedObjects: 3 } });
    });
    await browser.route('**/admin/threads/owner/workspace?*', async route => {
      if (new URL(route.request.url).searchParams.get('sandboxId') === extraSandboxId) return route.fulfill({ status: 200, json: buildLayerfsDiagFixture(borrowed, storeEpoch, extraStorage) });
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

    const extraWorkspaceUrl = new RegExp(`/admin/threads/owner/workspace\\?.*sandboxId=${encodeURIComponent(extraSandboxId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
    await Promise.all([
      browser.waitForResponse({ method: 'GET', url: extraWorkspaceUrl }),
      browser.locator(`[data-ws="${extraSandboxId}"]`).click(),
    ]);
    await expect(browser).toHaveClass(browser.locator(`[data-ws="${extraSandboxId}"]`), /is-on/);
    await expect(browser).toHaveClass(browser.locator('[data-sb-mode="scratch"]'), /is-on/);
    await Promise.all([
      browser.waitForResponse({ method: 'PUT', url: '**/admin/threads/owner/workspace/storage*' }),
      browser.waitForResponse({ method: 'GET', url: '**/admin/threads/owner/workspace?*' }),
      browser.locator('[data-sb-mode="layerfs"]').click(),
    ]);
    assert.deepEqual(storagePuts.at(-1), { sandboxId: extraSandboxId, storage: 'layerfs' });
    await expect(browser).toHaveClass(browser.locator('[data-sb-mode="layerfs"]'), /is-on/);

    for (const pillText of ['保温中', '冷启 25%', 'P50 380ms', '+45s']) await expect(browser.locator('.sb-lifecycle-pill')).toContainText(pillText);
    const diag = browser.locator('.sb-layerfs-diag');
    await expect(diag).toBeVisible();
    for (const snippet of ['实际提交 2', '无变更 2', '内联 exec+commit', 'daemon #102', '等锁 9 ms', '持锁 301 ms', 'byName 3 ms', 'storeOpen 5 ms', 'commitRpc(余) 12 ms', '最近冷启动失败', '子步骤 branch_get', 'Busy']) {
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
    await Promise.all([
      browser.waitForResponse({ method: 'GET', url: /\/admin\/threads\/owner\/workspace(?:\?|$)/ }),
      browser.locator('[data-ws]').first().click(),
    ]);
    await expect(browser).toHaveClass(browser.locator('[data-ws]').first(), /is-on/);
    await Promise.all([
      browser.waitForResponse({ method: 'GET', url: extraWorkspaceUrl }),
      browser.locator(`[data-ws="${extraSandboxId}"]`).click(),
    ]);
    await expect(browser).toHaveClass(browser.locator(`[data-ws="${extraSandboxId}"]`), /is-on/);
    await expect(browser.locator('.sb-layerfs-diag')).toBeVisible();
    await expect(browser.locator('#sb-reset-layerfs')).toHaveCount(0);

    for (const width of [390, 320]) {
      await browser.setViewport({ width, height: 844 });
      await assertNoOverflow(browser, `mobile-${width}-sandbox-layerfs`);
    }
  } finally {
    await clearRoutes(app, browser);
  }
});

test('跨通道消息贴底与上翻发消息回底、子任务历史检视、步骤卡片、轨迹异常筛选、归档分页、压缩状态栏与用量联动', { session: 'console-admin' }, async ({ app, browser }) => {
  try {
    await browser.setViewport({ width: 1440, height: 960 });
    await app.open('/admin/#v=chat');
    await waitForModuleReady(browser, 'chat');
    await expect(browser.locator('#chat-stream-box')).toContainText('演示群跨端消息-');
    await expect(browser.locator('.chat-src-badge.is-qq').first()).toHaveText('IM');
    await expect(browser.locator('#joule-dock-arrow')).toHaveText('↙');
    assert.equal(await browser.evaluate(() => {
      const r = document.getElementById('joule-dock-badge')?.getBoundingClientRect();
      return Boolean(r && r.left >= 2 && r.right <= window.innerWidth - 2);
    }), true);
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
    await expect(browser.locator(subSpawnTurn)).toBeVisible();
    await assertChatAtBottom(browser, '上翻状态下发送消息后重新贴底');
    await expect(browser.locator(`.chat-turn:has(.chat-body:has-text("[子 agent 完成]")) .chat-message.assistant[data-source="web"] .chat-body:has-text("子任务回报:${subMarker}")`)).toBeVisible({ timeout: 30_000 });
    assert.deepEqual(await browser.evaluate(() => {
      const reportCard = document.querySelector('.chat-msg.chat-card-subagent');
      const reportTurn = reportCard?.closest('.chat-turn');
      const assistantCard = reportTurn?.querySelector('.chat-msg.is-assistant');
      const reportRect = reportCard?.getBoundingClientRect();
      const assistantRect = assistantCard?.getBoundingClientRect();
      return {
        isSystem: Boolean(reportCard?.classList.contains('is-system') && !reportCard.classList.contains('is-user')),
        isRight: Boolean(reportCard?.classList.contains('is-right')),
        rightOfAssistant: Boolean(reportRect && assistantRect && reportRect.left > assistantRect.left),
        nodes: reportTurn ? [...reportTurn.querySelectorAll('.chat-turn-node')].map(n => n.textContent?.trim()) : [],
      };
    }), { isSystem: true, isRight: true, rightOfAssistant: true, nodes: ['01', '02'] });

    await browser.locator('#chat-sub-pop > summary').click();
    assert.equal(await browser.evaluate(() => Boolean(document.getElementById('chat-sub-pop')?.hasAttribute('open'))), true);
    await browser.locator('#chat-input').click();
    assert.equal(await browser.evaluate(() => Boolean(document.getElementById('chat-sub-pop')?.hasAttribute('open'))), false);
    await browser.locator('#chat-sub-pop > summary').click();
    await Promise.all([browser.waitForResponse({ method: 'GET', url: '**/admin/subagents/*/history*' }), browser.locator('#chat-sub-pop [data-sub-pick]').first().click()]);
    assert.equal(await browser.evaluate(() => Boolean(document.getElementById('chat-sub-pop')?.hasAttribute('open'))), false);
    await expect(browser.locator('#chat-back-parent')).toBeVisible();
    await expect(browser.locator('[data-scroll-key="subagent-stream"]')).toContainText(`子任务结果:${subMarker}`);
    await browser.locator('#chat-back-parent').click();
    await expect(browser.locator('#chat-stream-box')).toContainText(`子任务回报:${subMarker}`);

    await browser.route('**/admin/threads/owner/trace*', async route => {
      const res = await route.fetch(), raw: unknown = await res.json();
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
    assert.equal(await browser.evaluate(() => {
      const mainRect = document.querySelector('.chat-stage-main')?.getBoundingClientRect();
      const drawerRect = document.querySelector('.chat-trace-drawer')?.getBoundingClientRect();
      const sendBtn = document.getElementById('chat-send');
      const sendRect = sendBtn?.getBoundingClientRect();
      const hit = sendRect ? document.elementFromPoint(sendRect.left + sendRect.width / 2, sendRect.top + sendRect.height / 2) : null;
      return Boolean(mainRect && drawerRect && sendBtn && mainRect.right <= drawerRect.left && (hit === sendBtn || sendBtn.contains(hit)));
    }), true);
    const allNodes = await browser.locator('#trace-tree .execution-node').count();
    assert.ok(allNodes > 1);

    const modelSpanBtn = browser.locator('#trace-tree .execution-node').filter({ hasText: 'LLM' }).first();
    await expect(modelSpanBtn).toBeVisible();
    await expect(browser.locator('#trace-expand-open')).toHaveCount(0);
    await expect(browser.locator('[data-trace-expand]')).toHaveCount(0);
    await expect(browser.locator('.trace-detail-pane')).toHaveCount(0);
    await modelSpanBtn.click();
    await expect(browser.locator('#trace-full-inspector')).toBeVisible();
    await expect(browser.locator('#chat-trace-back')).toHaveCount(0);
    await expect(browser.locator('#trace-full-inspector [data-trace-mode="styled"].is-on')).toBeVisible();
    await expect(browser.locator('#trace-full-inspector .tf-sys-sec').first()).toBeVisible();
    await expect(browser.locator('#trace-full-inspector')).toContainText('System Prompt');
    await expect(browser.locator('#trace-full-inspector')).toContainText('模型输出');
    await browser.locator('#trace-full-inspector [data-trace-mode="raw"]').click();
    await expect(browser.locator('#trace-full-inspector [data-trace-mode="raw"].is-on')).toBeVisible();
    await expect(browser.locator('#trace-full-inspector .tf-sys-sec')).toHaveCount(0);
    await expect(browser.locator('#trace-full-inspector pre.tf-code.is-system')).toBeVisible();
    await browser.locator('#trace-full-inspector [data-trace-mode="styled"]').click();
    await expect(browser.locator('#trace-full-inspector .tf-sys-sec').first()).toBeVisible();

    const toolSpanId = await browser.evaluate(() => {
      const uuidRe = /^[0-9a-f-]{36}$/;
      const nodes = [...document.querySelectorAll<HTMLElement>('#trace-full-inspector #trace-tree [data-trace-node]')];
      const hit = nodes.find((el) => el.textContent?.includes('TOOL') && uuidRe.test(el.dataset.traceNode || ''));
      return hit?.dataset.traceNode || null;
    });
    assert.ok(toolSpanId);
    await browser.locator(`#trace-full-inspector [data-trace-node="${toolSpanId}"]`).click();
    await expect(browser.locator('#trace-full-inspector')).toContainText('返回结果');
    await browser.keyboard.press('Escape');
    await expect(browser.locator('#trace-full-inspector')).toHaveCount(0);
    await expect(browser.locator('.chat-trace-drawer')).toBeVisible();

    await browser.locator('#trace-issues').click();
    await expect(browser.locator('#trace-tree .execution-node')).toHaveCount(1);
    await browser.locator('[data-trace-node="tool-unk"]').click();
    await expect(browser.locator('#trace-full-inspector')).toBeVisible();
    await expect(browser.locator('#trace-full-inspector')).toContainText('mayHaveSideEffects');
    await browser.locator('#chat-reset').click();
    await expect(browser.locator('#chat-reset')).toHaveText('确认清空');
    await browser.keyboard.press('Escape');
    await expect(browser.locator('#chat-reset')).toHaveText('归档清空');
    await expect(browser.locator('#trace-full-inspector')).toHaveCount(1);
    await browser.keyboard.press('Escape');
    await expect(browser.locator('#trace-full-inspector')).toHaveCount(0);
    await expect(browser.locator('#trace-tree')).toHaveCount(1);
    await browser.keyboard.press('Escape');
    await expect(browser.locator('#trace-tree')).toHaveCount(0);
    assert.equal(await browser.evaluate(() => document.body.classList.contains('in-module')), true);

    let postChatMode: 'pass' | 'fail' | 'hold' = 'fail';
    let releaseHeldPost: (() => void) | null = null;
    let markPostArrived: (() => void) | null = null;
    const heldPostArrived = new Promise<void>(resolve => { markPostArrived = resolve; });
    await browser.route('**/admin/threads/owner/chat', async route => {
      if (route.request.method !== 'POST' || postChatMode === 'pass') return route.continue();
      if (postChatMode === 'hold') {
        markPostArrived?.();
        await new Promise<void>(resolve => { releaseHeldPost = resolve; });
      }
      return route.fulfill({ status: 500, json: { error: 'unavailable' } });
    });

    await browser.locator('#chat-input').fill('');
    const singleLineHeight = await browser.evaluate(() => document.getElementById('chat-input')?.getBoundingClientRect().height ?? 0);
    const rollbackDraft = '第一行回滚草稿\n第二行补充参数\n第三行验收条件';
    await browser.locator('#chat-input').click();
    await browser.locator('#chat-input').fill(rollbackDraft);
    const expandedHeight = await browser.evaluate(() => document.getElementById('chat-input')?.getBoundingClientRect().height ?? 0);
    assert.ok(expandedHeight > singleLineHeight + 14);
    await Promise.all([
      browser.waitForResponse({ method: 'POST', url: '**/admin/threads/owner/chat' }),
      browser.keyboard.press('Enter'),
    ]);
    await expect(async () => {
      const snap = await browser.evaluate(() => {
        const el = document.getElementById('chat-input');
        return el instanceof HTMLTextAreaElement
          ? { val: el.value, focused: document.activeElement === el, h: el.getBoundingClientRect().height }
          : null;
      });
      assert.ok(snap && snap.focused && snap.val === rollbackDraft && snap.h > singleLineHeight + 14);
    }).toPass();

    postChatMode = 'hold';
    const heldRespPromise = browser.waitForResponse({ method: 'POST', url: '**/admin/threads/owner/chat' });
    await browser.locator('#chat-input').fill('待失败旧消息A');
    await browser.keyboard.press('Enter');
    await heldPostArrived;
    await browser.keyboard.type('在途新草稿B');
    assert.equal(await controlVal(browser, 'chat-input'), '在途新草稿B');
    releaseHeldPost?.();
    await heldRespPromise;
    await expect(browser.locator('#chat-send')).toHaveText('发送');
    assert.deepEqual(await browser.evaluate(() => {
      const el = document.getElementById('chat-input');
      return el instanceof HTMLTextAreaElement ? { val: el.value, focused: document.activeElement === el } : null;
    }), { val: '在途新草稿B', focused: true });
    await browser.locator('#chat-input').fill('');
    postChatMode = 'pass';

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

    let compactMode: 'real' | 'compacting' | 'switch' | 'active' | 'archived' = 'compacting';
    await browser.route('**/admin/threads/owner/chat*', async route => {
      if (route.request.method !== 'GET' || compactMode === 'real') return route.continue();
      if (compactMode === 'archived') {
        return route.fulfill({
          status: 200,
          json: {
            messages: [],
            revision: 9,
            delta: false,
            active: 0,
            compacting: false,
            switchCompacting: false,
            lastReset: { label: '手动归档 17:45', at: Date.now(), generation: 9 },
          },
        });
      }
      const res = await route.fetch(), raw: unknown = await res.json(), base = isRecord(raw) ? raw : {};
      const patch = compactMode === 'compacting' ? { compacting: true, switchCompacting: false, active: 0 }
        : compactMode === 'switch' ? { compacting: true, switchCompacting: true, active: 1 }
          : { compacting: false, switchCompacting: false, active: 1 };
      await route.fulfill({ status: 200, json: { ...base, ...patch } });
    });
    await browser.route('**/admin/threads/owner/reset', async route => {
      if (route.request.method !== 'POST') return route.continue();
      compactMode = 'archived';
      await route.fulfill({ status: 200, json: { status: 'reset', generation: 9 } });
    });
    await browser.route('**/admin/threads/owner/progress*', async route => {
      if (compactMode !== 'active') return route.continue();
      const lastTurn = new URL(route.request.url).searchParams.getAll('turn').at(-1) ?? '';
      await route.fulfill({ status: 200, json: lastTurn ? [{ turnId: lastTurn, active: true, steps: [{ title: '检索日志', status: 'done' }, { title: '汇总诊断', status: 'in_progress' }] }] : [] });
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
    await expect(browser.locator('.chat-step-summary').first()).toHaveText('1/2 步骤');
    await expect(browser.locator('.chat-steps').first()).toContainText('检索日志');
    await expect(browser.locator('.chat-steps').first()).toContainText('汇总诊断');
    await browser.locator('#chat-reset').click();
    await expect(browser.locator('#chat-reset')).toHaveText('确认清空');
    await browser.locator('#chat-reset').click();
    await expect(browser.locator('.chat-archived-plate')).toContainText('会话已归档');
    await expect(browser.locator('#chat-open-archive')).toBeVisible();
    await browser.locator('#chat-open-archive').click();
    await expect(browser.locator('#chat-history-panel')).toBeVisible();
    await browser.locator('#chat-history-close').click();
    compactMode = 'real';

    let sawErrorFilter = false;
    let usageCase: 'real' | 'model-key' | 'tools' | 'colon-locate' | 'unpriced' | 'mixed' | 'zero' = 'real';
    const colonLocateRequests: Array<Record<string, unknown>> = [{ id: 'colon-locate-request', startedAt: Date.now(), provider: 'faux', model: 'test', status: 'done', thread: 'group:12345', actor: 'thread', purpose: 'conversation', binding: { turnId: 'answer:67890', inputId: 'web:colon-locate', generation: 0 } }];
    const colonTraceUrls: string[] = [];
    const requestModelQueries: Array<string | null> = [];
    const usageModels = [
      { model: 'faux/test', requests: 1, inputTokens: 800, outputTokens: 200 },
      { model: 'other/test', requests: 1, inputTokens: 200, outputTokens: 50 },
      { model: '', requests: 1, inputTokens: 0, outputTokens: 0 },
    ];
    const modelKeyRequests = [
      { id: 'one', key: 'faux/test', startedAt: Date.now(), provider: 'faux', model: 'test' },
      { id: 'two', key: 'other/test', startedAt: Date.now(), provider: 'other', model: 'other/test' },
      { id: 'unknown', key: '', startedAt: Date.now(), provider: 'faux', model: '' },
    ];
    const usageToolPreviewNames = ['codemode', 'codemode', 'codemode', 'tool1', 'tool2', 'tool3', 'tool4', 'tool5', 'tool6', 'tool7', 'tool8'];
    const usageToolNames = [...usageToolPreviewNames, 'tool9'];
    let releaseToolsDetail: (() => void) | null = null;
    const toolsDetailGate = new Promise<void>(resolve => { releaseToolsDetail = resolve; });
    const usageToolRequests = [
      { id: 'tools-many', startedAt: Date.now(), provider: 'faux', model: 'test', status: 'done', costUsd: 0.12, inputTokens: 100, outputTokens: 50, thread: 'owner', actor: 'thread', purpose: 'conversation', binding: { turnId: 'turn:tools-many', inputId: 'web:tools-many', generation: 0 }, toolCalls: usageToolPreviewNames.map((name, i) => ({ id: `tools-call-${i}`, name })) },
      { id: 'tools-empty', startedAt: Date.now() - 1, provider: 'faux', model: 'test', status: 'done', costUsd: 0.01, inputTokens: 80, outputTokens: 30, thread: 'owner', actor: 'thread', purpose: 'conversation', binding: { turnId: 'turn:tools-empty', inputId: 'web:tools-empty', generation: 0 }, toolCalls: [] },
    ];
    await browser.route(/\/admin\/usage(?:\?|$)/, async route => {
      if (usageCase === 'real') return route.continue();
      if (usageCase === 'model-key') {
        const key = new URL(route.request.url).searchParams.get('model');
        const matches = usageModels.filter(m => !key || m.model === key);
        return route.fulfill({ status: 200, json: { summary: { requests: matches.length, inputTokens: matches.reduce((s, m) => s + m.inputTokens, 0) }, models: matches, choices: ['faux/test', '', 'other/test', 'faux/test', 'extra/model'], series: [], bucket: 3600_000 } });
      }
      if (usageCase === 'tools') {
        return route.fulfill({ status: 200, json: { summary: { requests: 2, inputTokens: 180, outputTokens: 80, cacheRead: 0, costUsd: 0.13, costMeasured: 2 }, models: [{ model: 'test', requests: 2, inputTokens: 180, outputTokens: 80, costUsd: 0.13, costMeasured: 2 }], choices: ['test'], series: [], bucket: 3600_000 } });
      }
      if (usageCase === 'colon-locate') return route.fulfill({ status: 200, json: { summary: { requests: 1, inputTokens: 0, outputTokens: 0 }, models: [{ model: 'test', requests: 1, inputTokens: 0, outputTokens: 0 }], choices: ['test'], series: [], bucket: 3600_000 } });
      const summary = usageCase === 'unpriced' ? { requests: 1, costUsd: null, costMeasured: 0 } : usageCase === 'mixed' ? { requests: 2, costUsd: 0.12, costMeasured: 1 } : { requests: 1, costUsd: 0, costMeasured: 1 };
      const model = { model: 'pricing/test', inputTokens: 0, outputTokens: 0, ...summary };
      await route.fulfill({ status: 200, json: { summary, models: [model], series: [], choices: [model.model], bucket: 3600_000 } });
    });
    await browser.route(/\/admin\/requests(?:\/|\?|$)/, async route => {
      const url = new URL(route.request.url);
      if (usageCase === 'model-key') {
        if (url.pathname.startsWith('/admin/requests/')) return route.fulfill({ status: 200, json: { request: { id: url.pathname.split('/').pop() }, detailAvailable: false } });
        const key = url.searchParams.get('model');
        requestModelQueries.push(key);
        return route.fulfill({ status: 200, json: { requests: modelKeyRequests.filter(r => !key || r.key === key) } });
      }
      if (usageCase === 'tools') {
        if (url.pathname.startsWith('/admin/requests/')) {
          const id = url.pathname.split('/').pop() ?? '';
          if (id === 'tools-many') await toolsDetailGate;
          const row = usageToolRequests.find(r => r.id === id)!;
          const names = id === 'tools-many' ? usageToolNames : [];
          return route.fulfill({
            status: 200,
            json: {
              request: { ...row, toolCalls: names.map((name, i) => ({ id: `tools-call-${i}`, name })) },
              detailAvailable: true,
              context: { system: { text: '测试系统提示词', chars: 8, truncated: false }, messages: [{ role: 'user', text: '测试输入', chars: 4, truncated: false }], messageCount: 1 },
              response: { text: '测试输出', chars: 4, truncated: false },
              tools: names.map((name, i) => ({ id: `tools-trace-${i}`, callId: `tools-call-${i}`, name, status: 'done' })),
              related: [],
            },
          });
        }
        return route.fulfill({ status: 200, json: { requests: usageToolRequests } });
      }
      if (usageCase === 'colon-locate') return route.fulfill({ status: 200, json: { requests: colonLocateRequests } });
      if (usageCase !== 'real') {
        const costs = usageCase === 'unpriced' ? [null] : usageCase === 'mixed' ? [null, 0.12] : [0.12];
        const rows = costs.map((costUsd, i) => ({ id: `req-${i}`, startedAt: Date.now(), provider: 'pricing', model: 'test', status: 'done', costUsd }));
        if (url.pathname.startsWith('/admin/requests/')) return route.fulfill({ status: 200, json: { request: rows[0], detailAvailable: false } });
        return route.fulfill({ status: 200, json: { requests: rows } });
      }
      if (url.pathname.startsWith('/admin/requests/')) {
        const res = await route.fetch(), raw: unknown = await res.json();
        if (isRecord(raw) && isRecord(raw.context)) return route.fulfill({ status: 200, json: { ...raw, context: { ...raw.context, messages: Array.from({ length: 45 }, (_, i) => ({ role: 'user', text: `快照消息 ${i}`, chars: 8, truncated: false })), messageCount: 45 } } });
        return route.fulfill({ status: res.status, body: await res.text() });
      }
      if (url.searchParams.get('status') === 'error') sawErrorFilter = true;
      await route.continue();
    });
    await browser.route(/\/admin\/threads\/.*\/trace(?:\?|$)/, async route => {
      if (usageCase === 'colon-locate') {
        const url = new URL(route.request.url);
        colonTraceUrls.push(url.pathname + url.search);
        return route.fulfill({ status: 200, json: { thread: 'group:12345', turnId: 'answer:67890', observations: [] } });
      }
      await route.continue();
    });

    await Promise.all([
      browser.waitForResponse({ method: 'GET', url: /\/admin\/usage(?:\?|$)/ }),
      browser.waitForResponse({ method: 'GET', url: /\/admin\/requests(?:\?|$)/ }),
      browser.waitForResponse({ method: 'GET', url: /\/admin\/requests\/[^/?]+/ }),
      browser.evaluate(() => { location.hash = '#v=usage'; }),
    ]);
    await waitForModuleReady(browser, 'usage');
    await expect(browser.locator('.u-wave-svg rect').first()).toBeVisible();
    await expect(browser.locator('.u-req-item').first()).toBeVisible();
    await browser.locator('#u-ctx-drawer > summary').click();
    await expect(browser.locator('#u-ctx-drawer [data-usage-snap-mode="styled"].is-on')).toBeVisible();
    await browser.locator('#u-ctx-drawer [data-usage-snap-mode="raw"]').click();
    await expect(browser.locator('#u-ctx-drawer [data-usage-snap-mode="raw"].is-on')).toBeVisible();
    await expect(browser.locator('#u-ctx-drawer pre.tf-code.is-system')).toBeVisible();
    await browser.locator('#u-ctx-drawer [data-usage-snap-mode="styled"]').click();
    await expect(browser.locator('#u-ctx-drawer [data-usage-snap-mode="styled"].is-on')).toBeVisible();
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
    assert.deepEqual(await browser.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-model-pick]')].map(e => e.dataset.modelPick)), ['faux/test', 'other/test']);
    await expect(browser.locator('.u-seg-item[disabled] .u-seg-name')).toHaveText('—');
    assert.deepEqual(await browser.evaluate(() => { const s = document.getElementById('u-f-model'); return s instanceof HTMLSelectElement ? [...s.options].map(o => o.value) : []; }), ['', 'faux/test', 'other/test', 'extra/model']);
    await Promise.all([
      browser.waitForResponse({ method: 'GET', url: '**/admin/usage*' }),
      browser.waitForResponse({ method: 'GET', url: /\/admin\/requests(?:\?|$)/ }),
      browser.locator('[data-model-pick="faux/test"]').click(),
    ]);
    assert.equal(requestModelQueries.at(-1), 'faux/test');
    await expect(browser.locator('#u-in')).toHaveText('800');
    assert.deepEqual(await browser.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-req-id]')].map(e => e.dataset.reqId)), ['one']);
    await Promise.all([
      browser.waitForResponse({ method: 'GET', url: '**/admin/usage*' }),
      browser.waitForResponse({ method: 'GET', url: /\/admin\/requests(?:\?|$)/ }),
      setField(browser, '#u-f-model', 'other/test', 'change'),
    ]);
    assert.equal(requestModelQueries.at(-1), 'other/test');
    await expect(browser.locator('#u-in')).toHaveText('200');
    assert.deepEqual(await browser.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-req-id]')].map(e => e.dataset.reqId)), ['two']);

    usageCase = 'colon-locate';
    await app.open('/admin/?r=colon-locate#v=usage');
    await waitForModuleReady(browser, 'usage');
    const colonLocate = browser.locator('[data-req-locate]');
    await expect(colonLocate).toBeVisible();
    assert.deepEqual(await browser.evaluate(() => { const el = document.querySelector<HTMLElement>('[data-req-locate]'); return { thread: el?.dataset.reqLocateThread, turn: el?.dataset.reqLocateTurn }; }), { thread: 'group:12345', turn: 'answer:67890' });
    await colonLocate.click();
    await waitForModuleReady(browser, 'chat');
    assert.deepEqual(colonTraceUrls, ['/admin/threads/group%3A12345/trace?turn=answer%3A67890']);

    usageCase = 'tools';
    await app.open('/admin/?r=tools#v=usage');
    await waitForModuleReady(browser, 'usage');
    await expect(browser.locator('.u-reader-card .u-tools-section')).toBeVisible();
    await expect(browser.locator('.u-reader-card')).toContainText('本请求调用工具');
    await expect(browser.locator('.u-reader-card .u-tools-section .hw-sub-pill')).toHaveCount(8);
    await expect(browser.locator('.u-reader-card .u-tools-section .hw-sub-pill').filter({ hasText: 'codemode' })).toHaveText('codemode ×3');
    await expect(browser.locator('.u-reader-card .u-tools-section .hw-sub-pill').filter({ hasText: 'tool1' })).toHaveText('tool1');
    await expect(browser.locator('.u-reader-card [data-usage-tools-toggle]')).toHaveText('展开其余 1 项');
    await browser.locator('.u-reader-card [data-usage-tools-toggle]').click();
    await expect(browser.locator('.u-reader-card .u-tools-section .hw-sub-pill')).toHaveCount(9);
    await expect(browser.locator('.u-reader-card [data-usage-tools-toggle]')).toHaveText('收起');
    releaseToolsDetail?.();
    await expect(browser.locator('.u-reader-card .u-tools-section .hw-sub-pill')).toHaveCount(10);
    await expect(browser.locator('.u-reader-card [data-usage-tools-toggle]')).toHaveText('收起');
    await browser.locator('[data-req-id="tools-many"]').click();
    await expect(browser.locator('.u-reader-card .u-tools-section .hw-sub-pill')).toHaveCount(10);
    await expect(browser.locator('.u-reader-card [data-usage-tools-toggle]')).toHaveText('收起');
    await browser.locator('.u-reader-card [data-usage-tools-toggle]').click();
    await expect(browser.locator('.u-reader-card .u-tools-section .hw-sub-pill')).toHaveCount(8);
    await expect(browser.locator('.u-reader-card [data-usage-tools-toggle]')).toHaveText('展开其余 2 项');
    await browser.locator('.u-reader-card [data-usage-tools-toggle]').click();
    await expect(browser.locator('.u-reader-card .u-tools-section .hw-sub-pill')).toHaveCount(10);
    await browser.locator('[data-req-id="tools-empty"]').click();
    await expect(browser.locator('.u-reader-card .u-tools-section')).toHaveCount(0);
    await browser.locator('[data-req-id="tools-many"]').click();
    await expect(browser.locator('.u-reader-card .u-tools-section .hw-sub-pill')).toHaveCount(8);
    await expect(browser.locator('.u-reader-card [data-usage-tools-toggle]')).toHaveText('展开其余 2 项');

    const pricingCases: Array<['unpriced' | 'mixed' | 'zero', string, string, string[], boolean]> = [
      ['unpriced', '—', '未定价 · 1 个模型', ['—'], true],
      ['mixed', '$0.12', '仅已定价 1/2 · 1 个模型', ['—', '$0.12'], false],
      ['zero', '$0.00', '1 个模型', ['$0.12'], false],
    ];
    for (const [mode, val, sub, expectedRows, hasUnpricedReader] of pricingCases) {
      usageCase = mode;
      await app.open(`/admin/?r=${mode}#v=usage`);
      await waitForModuleReady(browser, 'usage');
      await expect(browser.locator('.u-hero-metrics .fs-stat-big.amber')).toHaveText(val);
      await expect(browser.locator('.u-hero-metrics')).toContainText(sub);
      assert.deepEqual(await browser.evaluate(() => [...document.querySelectorAll('.u-req-item .u-req-status')].map(el => el.textContent?.trim() ?? '')), expectedRows);
      if (mode !== 'zero') await expect(browser.locator('.u-req-item .u-req-status [title="未定价"]').first()).toHaveText('—');
      else await expect(browser.locator('.u-req-item .u-req-status [title="未定价"]')).toHaveCount(0);
      if (hasUnpricedReader) {
        await expect(browser.locator('.u-reader-card')).toContainText('未定价');
        assert.doesNotMatch(await browser.evaluate(() => document.querySelector('.u-reader-card')?.textContent ?? ''), /\$0\.00/);
      } else if (mode === 'zero') {
        assert.doesNotMatch(await browser.evaluate(() => document.querySelector('.u-reader-card')?.textContent ?? ''), /未定价/);
      }
    }
  } finally {
    await clearRoutes(app, browser);
  }
});

test('记忆 409 冲突提示与服务端分页、联系人增改、农历任务新建、提案审批与外部收件箱', { session: 'console-admin' }, async ({ app, browser }) => {
  const createdMemoryIds: string[] = [];
  let createdLunarOnceId = '';
  const tag = randomUUID().slice(0, 8);
  const seedMem = async (text: string) => {
    const row = await admin<{ id: string }>('/admin/mind/memories', 'POST', { domain: 'owner', visibility: 'owner_private', text });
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

    await openDrawerFor(browser, '#mem-add-in');
    await browser.locator('#mem-add-in').click();
    await browser.locator('#mem-add-in').fill('跨刷新保留的新建记忆草稿');
    for (const vis of ['owner_private', '']) {
      await Promise.all([
        browser.waitForResponse({ method: 'GET', url: '**/admin/mind/memories*' }),
        setField(browser, '#mem-vis', vis, 'change'),
      ]);
      await browser.evaluate(() => new Promise(requestAnimationFrame));
    }
    assert.deepEqual(await browser.evaluate(() => {
      const el = document.getElementById('mem-add-in');
      return el instanceof HTMLTextAreaElement ? { focused: document.activeElement === el, val: el.value } : null;
    }), { focused: true, val: '跨刷新保留的新建记忆草稿' });

    await browser.locator('#mem-edit-txt').click();
    assert.ok((await controlVal(browser, 'mem-edit-txt')).includes(`待恢复冲突-${tag}`));
    await browser.locator('#mem-edit-txt').fill('');
    for (const vis of ['owner_private', '']) {
      await Promise.all([
        browser.waitForResponse({ method: 'GET', url: '**/admin/mind/memories*' }),
        setField(browser, '#mem-vis', vis, 'change'),
      ]);
      await browser.evaluate(() => new Promise(requestAnimationFrame));
    }
    assert.deepEqual(await browser.evaluate(() => {
      const el = document.getElementById('mem-edit-txt');
      return el instanceof HTMLTextAreaElement ? { focused: document.activeElement === el, val: el.value } : null;
    }), { focused: true, val: '' });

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
    await Promise.all([browser.waitForResponse({ method: 'POST', url: '**/admin/mind/consolidate' }), browser.waitForResponse({ method: 'GET', url: '**/admin/mind/people' }), browser.locator('#mem-consolidate').click()]);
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
    const lunarFields: Array<[string, string, 'input' | 'change']> = [['#cron-new-name', '测试农历一次', 'input'], ['#cron-new-prompt', '新年提醒', 'input'], ['#cron-lunar-year', '2050', 'input'], ['#cron-lunar-month', '1', 'change'], ['#cron-lunar-day', '1', 'change'], ['#cron-new-time', '09:00', 'input']];
    for (const [sel, val, ev] of lunarFields) await setField(browser, sel, val, ev);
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
    await browser.locator(`[data-p-act="approve"][data-p-id="${propId}"]`).click();
    await expect(browser.locator('#module-stage')).toContainText('已批准');
    await browser.locator('[data-ptab="inbox"]').click();
    await browser.locator(`[data-ex-act="ack"][data-ex-id="${inboxId}"]`).click();
    await expect(async () => { assert.equal(inboxAcked, true); }).toPass();
  } finally {
    await clearRoutes(app, browser);
    await Promise.allSettled([
      ...createdMemoryIds.map(id => admin(`/admin/mind/memories/${id}`, 'DELETE')),
      createdLunarOnceId ? admin(`/admin/schedules/${createdLunarOnceId}/delete`, 'POST', {}) : Promise.resolve(),
      admin('/admin/skills/shop', 'DELETE'),
    ]);
  }
});

test('模型预设与推理强度、MCP 与 Cua Android ARC 真实增删改、事件源与邮箱交互', { session: 'console-admin' }, async ({ app, browser }) => {
  await browser.addInitScript(() => { window.open = () => null; });
  const modelPuts: Array<Record<string, unknown>> = [], codexCalls: string[] = [];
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
    await clearRoutes(app, browser);

    const mcpManageCalls: Array<Record<string, unknown>> = [];
    let mcpLoginCalled = false, mcpRefreshCalled = false, mcpLogoutCalled = false, arcOauthCalled = false;
    let injectAuthorizedOauth = false, linearEnabled = true, linearCredentialSet = true;
    await browser.route('**/admin/mcp/servers', async route => {
      const res = await route.fetch(), raw: unknown = await res.json();
      const servers = isRecord(raw) && Array.isArray(raw.servers) ? raw.servers : [];
      if (!injectAuthorizedOauth) return route.fulfill({ status: res.status, json: raw });
      const linearRow = {
        server: {
          id: 'linear', enabled: linearEnabled,
          transport: { kind: 'streamable-http', url: 'https://mcp.linear.app/mcp', headers: {} },
          credential: { kind: 'oauth', accountId: 'acc-lin', revision: '2', clientMetadataUrl: 'https://lin.example.test/client' },
          access: { kind: 'owner-private', revision: 'r-lin' }, tools: { allow: ['linear-list'], readOnly: ['linear-list'] }, replay: 'unsafe', resourceAllow: [],
        },
        revision: 'r-lin', credentialSet: linearCredentialSet,
      };
      await route.fulfill({ status: 200, json: { ...(isRecord(raw) ? raw : {}), servers: [...servers, linearRow] } });
    });
    await browser.route('**/admin/mcp/manage', async route => {
      const parsed: unknown = JSON.parse(route.request.postData ?? '{}');
      if (isRecord(parsed)) {
        mcpManageCalls.push(parsed);
        if (parsed.id === 'linear' && parsed.action === 'disable') { linearEnabled = false; return route.fulfill({ status: 200, json: { ok: true } }); }
      }
      await route.continue();
    });
    await browser.route('**/admin/mcp/*/login-link', async route => { mcpLoginCalled = true; await route.fulfill({ status: 200, json: { url: 'https://mcp.example.test/oauth' } }); });
    await browser.route('**/admin/mcp/linear/refresh', async route => { mcpRefreshCalled = true; await route.fulfill({ status: 200, json: { results: [] } }); });
    await browser.route('**/admin/mcp/linear/logout', async route => { mcpLogoutCalled = true; linearCredentialSet = false; await route.fulfill({ status: 200, json: { ok: true } }); });
    await browser.route('**/admin/cua/pair', async route => route.fulfill({ status: 200, json: { ticket: 'pair-ticket', expires: Date.now() + 60_000, origin: 'https://agent.example' } }));
    await browser.route('**/admin/cua/android/devices/*/oauth/start', async route => { arcOauthCalled = true; await route.fulfill({ status: 200, json: { url: 'https://arc.example.test/oauth' } }); });
    const openMcpReady = (path: string) => Promise.all([
      browser.waitForResponse({ method: 'GET', url: '**/admin/mcp/servers' }),
      browser.waitForResponse({ method: 'GET', url: '**/admin/cua/devices' }),
      browser.waitForResponse({ method: 'GET', url: '**/admin/cloudflare' }),
      browser.waitForResponse({ method: 'GET', url: '**/admin/cloudflare/changes' }),
      app.open(path),
    ]);
    await openMcpReady('/admin/?r=mcp#v=mcp');
    await waitForModuleReady(browser, 'mcp');
    await expect(browser.locator('#mcp-new-id')).toBeVisible();
    const mcpSeeds: Array<[string, string, string, string, string]> = [
      ['docs', 'none', 'https://docs.example.test/mcp', '', '[data-mcp-tog="docs"]'],
      ['scoped-oauth', 'oauth', 'https://oauth.example.test/mcp', 'read write', '[data-mcp-oauth="scoped-oauth"]'],
      ['edge-ws', 'reverse-websocket', '', '', '[data-mcp-tog="edge-ws"]'],
    ];
    for (const [id, auth, url, scope, waitSel] of mcpSeeds) {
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

    injectAuthorizedOauth = true;
    await openMcpReady('/admin/?r=mcp-auth#v=mcp');
    await waitForModuleReady(browser, 'mcp');
    await expect(browser.locator('[data-mcp-open="linear"]')).toBeVisible();
    await browser.locator('[data-mcp-open="linear"]').click();
    await expect(browser.locator('[data-mcp-oauth-refresh="linear"]')).toBeVisible();
    await expect(browser.locator('[data-mcp-logout="linear"]')).toBeVisible();
    await Promise.all([browser.waitForResponse({ method: 'POST', url: '**/admin/mcp/linear/refresh' }), browser.waitForResponse({ method: 'GET', url: '**/admin/mcp/servers' }), browser.locator('[data-mcp-oauth-refresh="linear"]').click()]);
    assert.equal(mcpRefreshCalled, true);
    await Promise.all([browser.waitForResponse({ method: 'POST', url: '**/admin/mcp/manage' }), browser.waitForResponse({ method: 'GET', url: '**/admin/mcp/servers' }), browser.locator('[data-mcp-tog="linear"]').click()]);
    assert.ok(mcpManageCalls.some(c => c.action === 'disable' && c.id === 'linear' && c.expectedRevision === 'r-lin'));
    await Promise.all([browser.waitForResponse({ method: 'POST', url: '**/admin/mcp/linear/logout' }), browser.waitForResponse({ method: 'GET', url: '**/admin/mcp/servers' }), browser.locator('[data-mcp-logout="linear"]').click()]);
    assert.equal(mcpLogoutCalled, true);
    await expect(browser.locator('[data-mcp-logout="linear"]')).toHaveCount(0);

    const waitMcpSync = () => Promise.all([
      browser.waitForResponse({ method: 'GET', url: '**/admin/mcp/servers' }),
      browser.waitForResponse({ method: 'GET', url: '**/admin/cua/devices' }),
      browser.waitForResponse({ method: 'GET', url: '**/admin/cloudflare' }),
      browser.waitForResponse({ method: 'GET', url: '**/admin/cloudflare/changes' }),
      browser.waitForResponse({ method: 'GET', url: '**/admin/agent-peers' }),
    ]);
    await browser.locator('[data-mcptab="cua"]').click();
    await setField(browser, '#cua-setup-token', 'a'.repeat(32));
    await Promise.all([waitMcpSync(), submitWait(browser, '#cua-setup-form', 'PUT', '**/admin/cua/setup')]);
    await expect(browser.locator('#cua-setup-form')).toBeHidden();
    await clickWait(browser, '#cua-pair-btn', 'POST', '**/admin/cua/pair');
    await expect(browser.locator('[data-pc-plat]')).toBeVisible();
    await setField(browser, '[data-pc-plat]', 'win', 'change');
    await expect(browser.locator('.mcp-cmd-box')).toContainText('-Origin');
    await expect(browser.locator('.mcp-cmd-box')).toContainText('-Ticket');
    const arcFields: Array<[string, string, 'input' | 'change']> = [['#arc-in-id', 'pixel-9', 'input'], ['#arc-in-name', 'Pixel 9', 'input'], ['#arc-in-url', 'https://pixel9.example.test/mcp', 'input'], ['#arc-in-auth', 'oauth', 'change'], ['#arc-in-scope', 'device:read', 'input']];
    for (const [sel, val, ev] of arcFields) await setField(browser, sel, val, ev);
    await Promise.all([waitMcpSync(), submitWait(browser, '#cua-arc-form', 'PUT', '**/admin/cua/android/devices')]);
    await expect(browser.locator('[data-cua-sel="android:pixel-9"]')).toBeVisible();
    await browser.locator('[data-cua-sel="android:pixel-9"]').click();
    await browser.locator('[data-cua-oauth="android:pixel-9"]').click();
    await expect(async () => { assert.equal(arcOauthCalled, true); }).toPass();
    await browser.locator('[data-cua-edit="android:pixel-9"]').click();
    await expect(browser.locator('#cua-arc-cancel')).toBeVisible();
    await browser.locator('#arc-in-url').fill('https://pixel9-v2.example.test/mcp');
    const [, arcEditRes] = await Promise.all([waitMcpSync(), clickWait(browser, '#cua-arc-form button[type="submit"]', 'PUT', '**/admin/cua/android/devices')]);
    assert.equal(arcEditRes.status, 200);
    await expect(browser.locator('#cua-arc-cancel')).toHaveCount(0);
    await browser.locator('[data-ren-open="android:pixel-9"]').click();
    await browser.locator('[data-ren-in="android:pixel-9"]').fill('新像素');
    await Promise.all([waitMcpSync(), clickWait(browser, '[data-ren-save="android:pixel-9"]', 'PUT', '**/admin/cua/name')]);
    await expect(browser.locator('#module-stage')).toContainText('新像素');
    await browser.locator('[data-ren-open="android:pixel-9"]').click();
    await browser.locator('[data-ren-in="android:pixel-9"]').fill('');
    await Promise.all([waitMcpSync(), clickWait(browser, '[data-ren-save="android:pixel-9"]', 'PUT', '**/admin/cua/name')]);
    await expect(browser.locator('[data-ren-in="android:pixel-9"]')).toHaveCount(0);
    await browser.locator('[data-cua-del="android:pixel-9"]').click();
    const [, arcDelRes] = await Promise.all([waitMcpSync(), clickWait(browser, '[data-cua-del="android:pixel-9"]', 'DELETE', '**/admin/cua/android/devices/*')]);
    assert.equal(arcDelRes.status, 200);

    for (const id of ['docs', 'scoped-oauth', 'edge-ws']) await admin('/admin/mcp/manage', 'POST', { action: 'delete', id }).catch(() => {});
    await clearRoutes(app, browser);

    const ghFilters = { requireLabels: ['bug'], excludeLabels: ['wontfix'], excludeSenders: ['renovate'] };
    const ghSource = {
      id: 'github', configured: true, paused: false, cursor: null, lastPollAt: null, held: 0,
      budget: { used: 25, perHour: 60 }, degraded: false, failures: 0, lastErrorCode: null,
      settings: { intervalS: 300, mergeWindowS: 60, budgetPerHour: 60, filters: ghFilters },
    };
    let ghValue: Record<string, unknown> = {
      repositoryIds: [{ installationId: 456, repositoryId: 42 }], selections: ['issues'], rules: [{ event: 'push', actions: '*' }],
      commentFilters: { excludeConnectedUser: true, ignoreBots: false }, paused: false,
      settings: { intervalS: 300, mergeWindowS: 60, budgetPerHour: 20, filters: ghFilters },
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
            configured: true, revision: '1', count: 2052, capacity: 5000, pendingCapacity: 200, value: ghValue,
            connections: { slug: 'test-app', installations: [{ installationId: 456, user: { id: 7, login: 'owner' }, repositories: [{ id: 42, name: 'SPCDTS/joule' }] }], identities: [{ id: 7, login: 'owner' }] },
            receipts: [{ delivery_id: 'del-01', received_at: now, repository: 'SPCDTS/joule', event: 'push', action: '', state: 'done', reason: null, outcome: 'silent' }],
          },
          runs: [{ source: 'outlook', status: 'silent', deliveredAt: now, events: 1, endedAt: now + 1000 }],
        },
      });
    });
    await browser.route('**/admin/github/**', async route => {
      const parsed: unknown = route.request.postData ? JSON.parse(route.request.postData) : undefined;
      const path = new URL(route.request.url).pathname;
      if (path === '/admin/github/config' && route.request.method === 'PUT' && isRecord(parsed) && isRecord(parsed.value)) ghValue = parsed.value;
      evCalls.push({ method: route.request.method, path, body: parsed });
      await route.fulfill({ status: 200, json: { ok: true } });
    });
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
    await expect(browser.locator('[data-es-sel="github"]')).toHaveCount(0);
    await browser.locator('[data-es-sel="gh"]').click();
    await expect(browser).toHaveClass(browser.locator('[data-es-sel="gh"]'), /is-on/);
    await expect(browser.locator('[data-es-sel="gh"]')).toContainText('25 / 60');
    assert.doesNotMatch(await browser.evaluate(() => document.querySelector('[data-es-sel="gh"]')?.textContent ?? ''), /2052 \/ 5000|\b200\b/);
    await expect(browser.locator('[data-es-sel="gh"] .hw-chip')).toHaveText('合并队列 0');
    assert.equal(await browser.evaluate(() => document.querySelector('[data-es-sel="gh"] .hw-chip')?.classList.contains('is-warn')), false);
    await expect(browser.locator('.hd-spec-v:has-text("暂存")')).toHaveText('0 暂存 · 0 失败');
    assert.equal(await browser.evaluate(() => [...document.querySelectorAll('.hd-spec-v')].find(el => el.textContent?.includes('暂存'))?.matches('.amber, .err')), false);

    ghSource.held = 2;
    await app.open('/admin/?r=ev-held#v=events/sources');
    await waitForModuleReady(browser, 'events');
    await browser.locator('[data-es-sel="gh"]').click();
    await expect(browser.locator('[data-es-sel="gh"] .hw-chip.is-warn')).toHaveText('合并队列 2');
    await expect(browser.locator('.hd-spec-v.amber')).toHaveText('2 暂存 · 0 失败');

    Object.assign(ghSource, { degraded: true, failures: 3, lastErrorCode: 'github_rate_limited' });
    await app.open('/admin/?r=ev2#v=events/sources');
    await waitForModuleReady(browser, 'events');
    await browser.locator('[data-es-sel="gh"]').click();
    await expect(browser.locator('[data-es-sel="gh"] .hw-sub-pill')).toHaveText('降级');
    await expect(browser.locator('[data-es-sel="gh"]')).toContainText('失败 3');
    await expect(browser.locator('[data-es-sel="gh"]')).toContainText('github_rate_limited');
    await expect(browser.locator('.hd-spec-v.err')).toHaveText('2 暂存 · 3 失败');

    await openDrawerFor(browser, '#ev-gh-drawer');
    await clickWait(browser, '#ev-gh-cap-refresh', 'POST', '**/admin/github/capabilities/refresh');
    await Promise.all([browser.waitForResponse({ method: 'PUT', url: '**/admin/github/config' }), browser.waitForResponse({ method: 'GET', url: '**/admin/event-sources*' }), browser.locator('[data-gh-rule="issues"]').click()]);
    const rulePut = evCalls.filter(c => c.path === '/admin/github/config' && c.method === 'PUT').at(-1);
    assert.ok(rulePut && isRecord(rulePut.body) && isRecord(rulePut.body.value) && Array.isArray(rulePut.body.value.rules));
    assert.ok(rulePut.body.value.rules.some(r => isRecord(r) && r.event === 'issues'));
    assert.ok(rulePut.body.value.rules.some(r => isRecord(r) && r.event === 'push'));

    await Promise.all([browser.waitForResponse({ method: 'PUT', url: '**/admin/github/config' }), browser.waitForResponse({ method: 'GET', url: '**/admin/event-sources*' }), submitForm(browser, '#ev-gh-cfg-form')]);
    const cfgPut = evCalls.filter(c => c.path === '/admin/github/config' && c.method === 'PUT').at(-1);
    assert.ok(cfgPut && isRecord(cfgPut.body) && isRecord(cfgPut.body.value) && isRecord(cfgPut.body.value.settings) && Array.isArray(cfgPut.body.value.rules));
    assert.ok(cfgPut.body.value.rules.some(r => isRecord(r) && r.event === 'issues'));
    assert.ok(cfgPut.body.value.rules.some(r => isRecord(r) && r.event === 'push'));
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
    await clearRoutes(app, browser);
  }
});

test('降级态下故障主题色与就绪健康态指示色解耦', { session: 'console-admin' }, async ({ app, browser }) => {
  try {
    const colonAlertId = JSON.stringify(['event_source', 'github', 'qq', 'paused:github:499500']);
    const plainAlertId = JSON.stringify(['model_failures', 'owner', 'qq', 'burst']);
    const alertStatuses = new Map([[colonAlertId, 'unacked'], [plainAlertId, 'unacked']]);
    const alertCalls: Array<{ id: string; decision: string }> = [];
    let alertFixture = false;
    const baseHealth = await admin<Record<string, unknown>>('/admin/health');
    const baseOverview = await admin<Record<string, unknown>>('/admin/overview');
    const baseComponents = isRecord(baseHealth.components) ? baseHealth.components : {};
    await browser.route('**/admin/health', async route => route.fulfill({
      status: 200,
      json: { ...baseHealth, overall: 'degraded', commit, components: { ...baseComponents, worker: 'ready', bridge: 'degraded', model: 'ready', requests: 'ready', r2: 'ready', events: 'ready', schedule: 'ready', sandbox: 'ready', mcp: 'degraded' } },
    }));
    await browser.route('**/admin/overview', async route => route.fulfill({
      status: 200,
      json: { ...baseOverview, commit, bridge: { connected: false, selfId: '10001', ignored: 0 } },
    }));
    await browser.route(/\/admin\/alerts(?:\/|\?|$)/, async route => {
      const url = new URL(route.request.url);
      if (route.request.method === 'POST') {
        const match = /^\/admin\/alerts\/([^/]+)\/(ack|resolve)$/.exec(url.pathname);
        assert.ok(match, url.pathname);
        const id = decodeURIComponent(match[1]!);
        const decision = match[2]!;
        alertCalls.push({ id, decision });
        assert.ok(alertStatuses.has(id), `unexpected alert id: ${id}`);
        alertStatuses.set(id, decision === 'ack' ? 'acked' : 'resolved');
        return route.fulfill({ status: 200, json: { id, decision } });
      }
      const alerts = alertFixture
        ? [colonAlertId, plainAlertId].map((id, i) => {
            const st = alertStatuses.get(id) ?? 'unacked';
            return { id, scope: i === 0 ? 'qq' : 'owner', origin: 'qq', message: `告警 ${i}`, updatedAt: Date.now(), lastSeenAt: Date.now(), occurrences: 1, status: st, ackedAt: st === 'acked' || st === 'resolved' ? Date.now() : null, closedAt: st === 'resolved' ? Date.now() : null };
          })
        : [];
      return route.fulfill({ status: 200, json: { alerts } });
    });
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
    alertFixture = true;
    await app.open('/admin/?r=alerts-colon#v=diag/alerts');
    await waitForModuleReady(browser, 'diag');
    await browser.locator('[data-al-filter="all"]').click();
    await expect(browser.locator('[data-al-sel]')).toHaveCount(2);
    for (const [index, id] of [colonAlertId, plainAlertId].entries()) {
      const card = browser.locator('[data-al-sel]').nth(index);
      await card.click();
      await expect(browser.locator('[data-al-act="ack"][data-al-id]')).toHaveAttribute('data-al-id', id);
      await Promise.all([browser.waitForResponse({ method: 'POST', url: '**/admin/alerts/**/ack' }), browser.locator('[data-al-act="ack"][data-al-id]').click()]);
      await expect(card).toContainText('已确认');
      await expect(browser.locator('[data-al-act="resolve"][data-al-id]')).toHaveAttribute('data-al-id', id);
      await Promise.all([browser.waitForResponse({ method: 'POST', url: '**/admin/alerts/**/resolve' }), browser.locator('[data-al-act="resolve"][data-al-id]').click()]);
      await expect(card).toContainText('已关闭');
    }
    assert.deepEqual(alertCalls, [
      { id: colonAlertId, decision: 'ack' }, { id: colonAlertId, decision: 'resolve' },
      { id: plainAlertId, decision: 'ack' }, { id: plainAlertId, decision: 'resolve' },
    ]);
    await browser.locator('[data-dtab="ops"]').click();
    await expect(browser.locator('#ops-save-btn')).toBeVisible();
    await assertColor('#ops-save-btn', diagAccent);
    await assertColor('.px-switch.is-on', 'rgba(56, 189, 248, 0.14)');
    await assertColor('.px-switch.is-on', diagAccent, { property: 'borderTopColor' });
    await assertColor('.px-switch.is-on', diagAccent, { pseudo: '::after' });
    await Promise.all([
      browser.waitForResponse({ method: 'GET', url: '**/admin/overview' }),
      browser.waitForResponse({ method: 'GET', url: '**/admin/deliveries*' }),
      browser.evaluate(() => { location.hash = '#v=im'; }),
    ]);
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
    await clearRoutes(app, browser);
  }
});

test('子任务菜单滚轮仅滚动菜单且边界不穿透主消息流', { session: 'console-admin' }, async ({ app, browser }) => {
  const subagents = Array.from({ length: 40 }, (_, index) => {
    const suffix = String(index + 1).padStart(12, '0');
    return {
      id: `30300000-0000-4000-8000-${suffix}`,
      task: `滚轮回归任务 ${index + 1}`,
      summary: `滚轮回归子任务 ${index + 1}`,
      status: 'done',
      createdAt: Date.now() - index * 1000,
      lastActiveAt: Date.now() - index * 1000,
    };
  });
  const wheelAt = async (selector: string, deltaY: number) => {
    const point = await browser.evaluate((sel: string) => {
      const node = document.querySelector(sel);
      if (!(node instanceof HTMLElement)) throw new Error('missing wheel target: ' + sel);
      const rect = node.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }, selector);
    await browser.mouse.move(point.x, point.y);
    await browser.mouse.wheel(0, deltaY);
    await delay(80);
  };
  try {
    await browser.route('**/admin/threads/owner/subagents*', async route => {
      if (route.request.method !== 'GET') return route.continue();
      await route.fulfill({ status: 200, json: subagents });
    });
    await browser.setViewport({ width: 1440, height: 960 });
    await app.open('/admin/#v=chat');
    await waitForModuleReady(browser, 'chat');
    await expect(async () => {
      const dims = await browser.evaluate(() => {
        const box = document.getElementById('chat-stream-box');
        return box ? { clientHeight: box.clientHeight, scrollHeight: box.scrollHeight } : null;
      });
      assert.ok(dims && dims.scrollHeight > dims.clientHeight + 1, `主消息流不可滚动: ${JSON.stringify(dims)}`);
    }).toPass();
    await browser.locator('#chat-sub-pop > summary').click();
    await expect(browser.locator('.chat-sub-menu')).toBeVisible();
    const initial = await browser.evaluate(() => {
      const menu = document.querySelector<HTMLElement>('.chat-sub-menu');
      const stream = document.getElementById('chat-stream-box');
      if (!menu || !stream) throw new Error('missing chat scroll containers');
      stream.scrollTop = 0;
      return { menuClient: menu.clientHeight, menuScroll: menu.scrollHeight, stream: stream.scrollTop };
    });
    assert.ok(initial.menuScroll > initial.menuClient + 1, `子任务菜单不可滚动: ${JSON.stringify(initial)}`);

    await wheelAt('.chat-sub-menu', 180);
    const afterDown = await browser.evaluate(() => ({ menu: document.querySelector<HTMLElement>('.chat-sub-menu')?.scrollTop ?? -1, stream: document.getElementById('chat-stream-box')?.scrollTop ?? -1 }));
    assert.ok(afterDown.menu > 0, `向下滚轮未滚动菜单: ${JSON.stringify(afterDown)}`);
    assert.equal(afterDown.stream, initial.stream);
    await wheelAt('.chat-sub-menu', -90);
    const afterUp = await browser.evaluate(() => ({ menu: document.querySelector<HTMLElement>('.chat-sub-menu')?.scrollTop ?? -1, stream: document.getElementById('chat-stream-box')?.scrollTop ?? -1 }));
    assert.ok(afterUp.menu < afterDown.menu, `向上滚轮未回滚菜单: ${JSON.stringify(afterUp)}`);
    assert.equal(afterUp.stream, initial.stream);

    await browser.evaluate(() => {
      const menu = document.querySelector<HTMLElement>('.chat-sub-menu');
      if (!menu) throw new Error('missing chat sub menu');
      menu.scrollTop = menu.scrollHeight;
    });
    const streamAtBottom = await browser.evaluate(() => document.getElementById('chat-stream-box')?.scrollTop ?? -1);
    await wheelAt('.chat-sub-menu', 500);
    assert.equal(await browser.evaluate(() => document.getElementById('chat-stream-box')?.scrollTop ?? -1), streamAtBottom);
    await browser.evaluate(() => {
      const menu = document.querySelector<HTMLElement>('.chat-sub-menu');
      if (!menu) throw new Error('missing chat sub menu');
      menu.scrollTop = 0;
    });
    const streamAtTop = await browser.evaluate(() => document.getElementById('chat-stream-box')?.scrollTop ?? -1);
    await wheelAt('.chat-sub-menu', -500);
    assert.equal(await browser.evaluate(() => document.getElementById('chat-stream-box')?.scrollTop ?? -1), streamAtTop);

    await browser.locator('[data-sub-toggle-all]').click();
    await expect(browser.locator('[data-sub-toggle-all]')).toHaveText('收起历史子任务');
    await expect(browser.locator('.chat-sub-menu')).toBeVisible();
    await expect(browser.locator('.chat-sub-menu-row')).toHaveCount(40);
    await expect(async () => {
      const dims = await browser.evaluate(() => {
        const menu = document.querySelector<HTMLElement>('.chat-sub-menu');
        return menu ? { clientHeight: menu.clientHeight, scrollHeight: menu.scrollHeight } : null;
      });
      assert.ok(dims && dims.scrollHeight > dims.clientHeight + 1, `展开后子任务菜单不可滚动: ${JSON.stringify(dims)}`);
    }).toPass();
    await browser.evaluate(() => {
      const stream = document.getElementById('chat-stream-box');
      const menu = document.querySelector<HTMLElement>('.chat-sub-menu');
      if (!stream || !menu) throw new Error('missing chat scroll containers');
      stream.scrollTop = 0;
      menu.scrollTop = 0;
    });
    const expandedStream = await browser.evaluate(() => document.getElementById('chat-stream-box')?.scrollTop ?? -1);
    await wheelAt('.chat-sub-menu', 5000);
    const expandedEnd = await browser.evaluate(() => {
      const menu = document.querySelector<HTMLElement>('.chat-sub-menu');
      return { menu: menu?.scrollTop ?? -1, end: menu ? menu.scrollHeight - menu.clientHeight : -1, stream: document.getElementById('chat-stream-box')?.scrollTop ?? -1 };
    });
    assert.ok(expandedEnd.menu >= expandedEnd.end - 1, `展开后菜单未滚到底部: ${JSON.stringify(expandedEnd)}`);
    assert.equal(expandedEnd.stream, expandedStream);

    await browser.locator('#chat-sub-pop > summary').click();
    await expect(browser.locator('#chat-sub-pop[open]')).toHaveCount(0);
    await browser.evaluate(() => {
      const stream = document.getElementById('chat-stream-box');
      if (!stream) throw new Error('missing chat stream');
      stream.scrollTop = 0;
    });
    const streamBeforeBackdrop = await browser.evaluate(() => document.getElementById('chat-stream-box')?.scrollTop ?? -1);
    const backdropPoint = await browser.evaluate(() => {
      const backdrop = document.getElementById('module-backdrop');
      const stage = document.getElementById('module-stage');
      if (!backdrop || !stage) throw new Error('missing module backdrop');
      const backRect = backdrop.getBoundingClientRect();
      const stageRect = stage.getBoundingClientRect();
      const x = Math.max(backRect.left + 1, stageRect.left - 2);
      const y = Math.max(backRect.top + 1, stageRect.top - 2);
      if (document.elementFromPoint(x, y) !== backdrop) throw new Error('backdrop point is covered');
      return { x, y };
    });
    await browser.mouse.move(backdropPoint.x, backdropPoint.y);
    await browser.mouse.wheel(0, 180);
    await delay(80);
    const streamAfterBackdrop = await browser.evaluate(() => document.getElementById('chat-stream-box')?.scrollTop ?? -1);
    assert.ok(streamAfterBackdrop > streamBeforeBackdrop, `非滚动区域未转发到主消息流: ${streamBeforeBackdrop} -> ${streamAfterBackdrop}`);
  } finally {
    await clearRoutes(app, browser);
  }
});
