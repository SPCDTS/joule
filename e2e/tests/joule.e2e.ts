import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test, type Browser } from '@e2e-dev/web';
import { expect, secrets } from 'e2e';
import { inSandbox } from '../staging-smoke.mjs';
import { admin, authorization, controlVal, request, requireModel, setField, waitForDeploymentReady, waitForModuleReady } from '../support.ts';
import { commit, origin } from '../target.mjs';

test.beforeAll(async () => {
  await waitForDeploymentReady({ requireAuth: true });
});

test('访客打开管理台，受保护的数据要求登录', async ({ app, browser }) => {
  assert.equal((await request('/admin/overview')).status, 401);
  await app.open('/admin/');
  await expect(browser.locator('#login-token')).toBeFocused();
  await browser.locator('#login-token').fill('invalid-e2e-password');
  await browser.locator('#login-form button').click();
  await expect(browser.locator('#login-message')).toContainText('口令无效');
});

test.setup('登录已部署的管理台', { sessions: ['joule-admin'] }, async ({ app, browser, session }) => {
  await app.open('/admin/');
  assert.equal(await browser.evaluate(() => location.origin), origin);
  const input = browser.locator('#login-token');
  await expect(input).toBeFocused();
  await input.fill(secrets.get('adminToken'));
  const [login] = await Promise.all([
    browser.waitForResponse({ method: 'POST', url: '**/admin/session' }),
    browser.locator('#login-form button').click(),
  ]);
  assert.equal(login.status, 200, '管理台登录请求');
  await expect(browser.locator('#commit')).toContainText(commit);
  await session.save('joule-admin');
});

async function openChatAndSend(browser: Browser, text: string) {
  await Promise.all([
    browser.waitForResponse({ method: 'GET', url: '**/admin/threads/owner/chat*' }),
    browser.locator('button[data-view="chat"]').click(),
  ]);
  await waitForModuleReady(browser, 'chat');
  await browser.locator('#chat-input').fill(text);
  const [sent] = await Promise.all([
    browser.waitForResponse({ method: 'POST', url: '**/admin/threads/owner/chat' }),
    browser.locator('#chat-send').click(),
  ]);
  assert.equal(sent.status, 202, '网页发送消息请求 HTTP ' + sent.status);
}

async function describeWebTurnFailure(marker: string): Promise<string> {
  try {
    const chat = await admin<{
      active?: number;
      queued?: number;
      compacting?: boolean;
      switchCompacting?: boolean;
      messages?: Array<{
        id?: string;
        role?: string;
        source?: string;
        status?: string | null;
        turnId?: string | null;
        text?: string;
        assets?: Array<{ name?: string; bytes?: number }>;
      }>;
    }>('/admin/threads/owner/chat?limit=20');
    const messages = Array.isArray(chat.messages) ? chat.messages : [];
    const userMsg = messages.find(m => m.role === 'user' && typeof m.text === 'string' && m.text.includes(marker));
    const turnId = userMsg?.turnId ?? null;
    const replies = turnId
      ? messages.filter(m => m.role === 'assistant' && m.turnId === turnId)
      : messages.filter(m => m.role === 'assistant').slice(-2);
    const replySummary = replies.map(m => {
      const assets = Array.isArray(m.assets) ? m.assets.map(a => `${a.name ?? '?'}(${a.bytes ?? 0}B)`).join(',') : '';
      const preview = String(m.text ?? '').replace(/\s+/g, ' ').slice(0, 120);
      return `[${m.source ?? '?'} assets=${assets || 'none'} text=${JSON.stringify(preview)}]`;
    }).join(' ');
    let traceSummary = '';
    if (turnId) {
      try {
        const trace = await admin<{ observations?: Array<{ kind?: string; label?: string; status?: string }> }>(
          '/admin/threads/owner/trace?turn=' + encodeURIComponent(turnId),
        );
        const obs = Array.isArray(trace.observations) ? trace.observations : [];
        traceSummary = ' trace=' + obs.slice(0, 12).map(o => `${o.kind ?? '?'}:${o.label ?? '?'}=${o.status ?? '?'}`).join(',');
      } catch (traceErr) {
        traceSummary = ' traceErr=' + (traceErr instanceof Error ? traceErr.message : String(traceErr));
      }
    }
    return `backend(active=${chat.active ?? '?'} queued=${chat.queued ?? '?'} compacting=${Boolean(chat.compacting)} switchCompacting=${Boolean(chat.switchCompacting)} userFound=${Boolean(userMsg)} userStatus=${userMsg?.status ?? 'none'} turnId=${turnId ?? 'none'} replies=${replySummary || 'none'}${traceSummary})`;
  } catch (err) {
    return 'backendDiagError=' + (err instanceof Error ? err.message : String(err));
  }
}

test.describe('管理员操作', () => {
  test.beforeEach(async ({ app, browser }) => {
    await app.open('/admin/');
    await expect(browser.locator('#logout')).toBeVisible();
  });

  test('刷新后保持会话，登出后重新进入需要口令', { session: 'joule-admin' }, async ({ browser }) => {
    await browser.goto('/admin/');
    await expect(browser.locator('#logout')).toBeVisible();
    await Promise.all([
      browser.waitForResponse({ method: 'DELETE', url: '**/admin/session' }),
      browser.locator('#logout').click(),
    ]);
    await browser.goto('/admin/');
    await expect(browser.locator('#login-form')).toBeVisible();
    const status = await browser.evaluate(async () => (await fetch('/admin/overview', { headers: { 'X-Joule-Admin': '1' } })).status);
    assert.equal(status, 401);
  });

  test('网页发消息，查看同一回合的回复、执行轨迹和持久化历史', { session: 'joule-admin' }, async ({ browser }) => {
    await requireModel();
    const marker = 'joule-e2e-' + randomUUID();
    await openChatAndSend(browser, '请在当前网页回复以下校验码，保留完整字符：' + marker);
    const turn = '.chat-turn:has(.chat-message.user .chat-body:has-text("' + marker + '"))';
    const reply = browser.locator(turn + ' .chat-message.assistant[data-source="web"] .chat-body:has-text("' + marker + '")');
    try {
      await expect(reply).toBeVisible({ timeout: 75_000 });
    } catch (error) {
      const diag = await describeWebTurnFailure(marker);
      throw new Error(`${error instanceof Error ? error.message : String(error)} | ${diag}`, { cause: error });
    }
    await browser.locator(turn + ' .chat-turn-link').click();
    await expect(browser.locator('#trace-tree .execution-node').first()).toBeVisible();
    await browser.reload();
    await expect(reply).toBeVisible();
  });

  test('沙箱导出文件，用户从当前网页回合下载原始字节', { session: 'joule-admin' }, async ({ browser }) => {
    test.setTimeout(180_000);
    await requireModel();
    await inSandbox(admin, 'scratch', async (id: string) => {
      const marker = 'joule-file-' + randomUUID();
      const name = marker + '.txt';
      await openChatAndSend(
        browser,
        '请在指定的 Scratch 沙箱执行。bash 和 sendIM 的 attachments 均须指定 sandboxId="' + id + '"。用 bash 在 /out 写入文件 ' + name + '，文件内容只有 ' + marker
        + '，没有换行。请用 sendIM({ attachments: [{ path, sandboxId: "' + id + '" }], final: true }) 将导出的文件发到当前网页对话。',
      );
      const attachment = browser.locator('.chat-message[data-source="web"] button[aria-label="下载 ' + name + '"]');
      try {
        await expect(attachment).toBeVisible({ timeout: 145_000 });
      } catch (error) {
        const diag = await describeWebTurnFailure(marker);
        throw new Error(`${error instanceof Error ? error.message : String(error)} | ${diag}`, { cause: error });
      }
      const file = await browser.waitForDownload(() => attachment.click());
      assert.equal(file.suggestedFilename, name);
      assert.deepEqual(await readFile(file.absolutePath), Buffer.from(marker));
    });
  });

  test('创建记忆并遗忘，重新载入后保留遗忘状态', { session: 'joule-admin' }, async ({ browser }) => {
    const text = 'e2e-' + randomUUID();
    const encodedText = encodeURIComponent(text);
    const queryUrl = new RegExp('/admin/mind/memories\\?.*q=' + encodedText + '(?:&|$)');
    const forgottenQueryUrl = new RegExp('/admin/mind/memories(?=\\?)(?=.*[?&]status=forgotten(?:&|$))(?=.*[?&]q=' + encodedText + '(?:&|$))');
    await Promise.all([
      browser.waitForResponse({ method: 'GET', url: '**/admin/mind/memories*' }),
      browser.goto('/admin/#v=memory/entries'),
    ]);
    await browser.evaluate(() => new Promise(requestAnimationFrame));
    const drawerSummary = browser.locator('#module-stage details.fs-drawer summary');
    await expect(drawerSummary).toBeVisible();
    if (await browser.locator('#module-stage details.fs-drawer:not([open])').count()) {
      await drawerSummary.click();
    }
    await browser.locator('#mem-add-in').fill(text);
    await browser.locator('#mem-add-subject').fill('待办');
    const [created] = await Promise.all([
      browser.waitForResponse({ method: 'POST', url: '**/admin/mind/memories' }),
      browser.locator('#mem-add-form button[type="submit"]').click(),
    ]);
    assert.equal(created.status, 201, '创建记忆请求');
    await expect(browser.locator('#status')).toContainText('记忆已添加');
    await expect(async () => { assert.equal(await controlVal(browser, 'mem-add-in'), ''); }).toPass();
    await Promise.all([
      browser.waitForResponse({ method: 'GET', url: queryUrl }),
      browser.locator('#mem-q').fill(text),
    ]);
    const cardSelector = '.mem-card:has(.mem-card-excerpt:text-is("' + text + '"))';
    const card = browser.locator(cardSelector);
    await expect(card).toBeVisible();
    const [forgotten] = await Promise.all([
      browser.waitForResponse({ method: 'DELETE', url: /\/admin\/mind\/memories\/[^/?]+$/ }),
      browser.locator(cardSelector + ' button:text-is("遗忘")').click(),
    ]);
    assert.equal(forgotten.status, 200, '遗忘记忆请求');
    await expect(browser.locator('#status')).toContainText('已遗忘记忆');
    await Promise.all([
      browser.waitForResponse({ method: 'GET', url: '**/admin/mind/memories*' }),
      browser.reload(),
    ]);
    await Promise.all([
      browser.waitForResponse({ method: 'GET', url: /\/admin\/mind\/memories\?.*status=forgotten/ }),
      setField(browser, '#mem-st', 'forgotten', 'change'),
    ]);
    await Promise.all([
      browser.waitForResponse({ method: 'GET', url: forgottenQueryUrl }),
      browser.locator('#mem-q').fill(text),
    ]);
    await expect(card).toBeVisible();
    await expect(card).toContainText('手动遗忘');
  });
});

test('上传附件，凭返回的引用下载并逐字节核对', async () => {
  const payload = 'Joule E2E 附件\n';
  const path = '/media/assets/e2e';
  const upload = await request(path + '?name=joule-e2e.txt', {
    method: 'POST',
    headers: { ...authorization(), 'Content-Type': 'text/plain' },
    body: payload,
  });
  assert.equal(upload.status, 201);
  const ref = await upload.json();
  assert.equal(ref.sha256, createHash('sha256').update(payload).digest('hex'));
  assert.equal(ref.bytes, Buffer.byteLength(payload));
  assert.match(ref.id, /^[a-f0-9]{64}$/);
  const download = await request(path + '/' + ref.id, { headers: authorization() });
  assert.equal(download.status, 200);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), Buffer.from(payload));
  assert.equal((await request(path + '/' + ref.id)).status, 401);
});

test('写入私有记忆，检索后遗忘', async () => {
  const path = '/admin/mind/memories';
  const text = '发布验收 ' + randomUUID().replaceAll('-', '').slice(0, 12);
  const memory = await admin<{ id: string }>(path, 'POST', { domain: 'owner', visibility: 'owner_private', text });
  assert.match(memory.id, /^[a-f0-9-]{36}$/);
  try {
    const list = await admin<{ items: Array<{ id: string; text: string }> }>(path + '?q=' + encodeURIComponent(text));
    assert.ok(list.items.some(m => m.id === memory.id && m.text === text));
  } finally {
    assert.equal((await admin<{ status: string }>(path + '/' + memory.id, 'DELETE')).status, 'forgotten');
  }
});
