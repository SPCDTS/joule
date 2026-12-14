import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from '@e2e-dev/web';
import { expect, secrets } from 'e2e';
import { inSandbox, verifyLayerfs } from '../staging-smoke.mjs';
import { commit, origin } from '../target.mjs';

const authorization = { Authorization: 'Bearer ' + process.env.STAGING_ADMIN_TOKEN };
const request = (path: string, options: RequestInit = {}) =>
  fetch(new URL(path, origin), { ...options, redirect: 'error', signal: AbortSignal.timeout(10_000) });

async function admin(path: string, method = 'GET', data?: unknown) {
  const response = await fetch(new URL(path, origin), {
    method, headers: { ...authorization, 'Content-Type': 'application/json' },
    body: JSON.stringify(data), redirect: 'error', signal: AbortSignal.timeout(30_000),
  });
  assert.ok(response.ok, method + ' ' + path.split('?')[0] + ' HTTP ' + response.status);
  return response.json();
}

// 先核对正在服务的版本，再写入测试数据。新版本或域名尚在传播时有界重试。
test.beforeAll(async () => {
  const deadline = Date.now() + 90_000;
  const stableMs = process.env.JOULE_E2E_LOCAL_ORIGIN ? 0 : 30_000;
  const pollMs = process.env.JOULE_E2E_LOCAL_ORIGIN ? 150 : 3000;
  let readySince: number | undefined;
  let reason = '尚未收到响应';
  do {
    try {
      const live = await request('/healthz');
      assert.equal(live.status, 200);
      assert.deepEqual(await live.json(), { ok: true });
      const health = await request('/admin/health', { headers: authorization });
      if (health.status === 401) throw Error('测试管理口令未被接受');
      assert.equal(health.status, 200);
      const report = await health.json();
      assert.equal(report.commit, commit, '提交号不匹配');
      for (const name of ['worker', 'requests', 'r2']) {
        assert.equal(report.components[name], 'ready', name + ' 未就绪');
      }
      // 口令轮换时同一测试域名可暂时同时命中新旧版本。确认表单接口签发 Cookie。
      const login = await request('/admin/session', {
        method: 'POST',
        headers: { Origin: origin, 'X-Joule-Admin': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: process.env.STAGING_ADMIN_TOKEN }),
      });
      assert.equal(login.status, 200, '登录探针 HTTP ' + login.status);
      assert.ok(login.headers.has('set-cookie'), '登录探针未签发 Cookie');
      await login.arrayBuffer();
      readySince ??= Date.now();
      if (Date.now() - readySince >= stableMs) return;
      reason = '部署就绪信号尚未持续 30 秒';
    } catch (error) {
      readySince = undefined;
      reason = error instanceof Error ? error.message : String(error);
    }
    await delay(pollMs);
  } while (Date.now() < deadline);
  throw Error('等待测试部署就绪超时。' + reason);
});

async function requireModel() {
  const health = await request('/admin/health', { headers: authorization });
  assert.equal(health.status, 200);
  const report = await health.json();
  assert.equal(report.components.model, 'ready', '测试环境需要配置可用的模型凭据：' + (report.model?.unavailable ?? 'unknown'));
}

test('访客打开管理台，受保护的数据要求登录', async ({ app, browser }) => {
  assert.equal((await request('/admin/overview')).status, 401);
  await app.open('/admin/');
  await expect(browser.locator('#login-token')).toBeFocused();
  await browser.locator('#login-token').fill('invalid-e2e-password');
  await browser.locator('#login-form button').click();
  await expect(browser.locator('#login-message')).toContainText('口令无效');
});

// 管理台先恢复 Cookie 再聚焦输入框。等待初始化完成后从正常表单取得一次会话。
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
  await expect(browser.locator('#commit')).toContainText(commit!);
  await session.save('joule-admin');
});

test.describe('管理员操作', () => {
  test.beforeEach(async ({ app, browser }) => {
    await app.open('/admin/');
    await expect(browser.locator('#logout')).toBeVisible();
  });

  test('刷新后保持会话，登出后重新进入需要口令', { session: 'joule-admin' }, async ({ browser }) => {
    await browser.goto('/admin/');
    await expect(browser.locator('#logout')).toBeVisible();
    // 登出按钮先切换界面，待服务端清除 Cookie 后再重新导航。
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
    await browser.locator('button[data-view="chat"]').click();
    await browser.locator('#chat-input').fill('请在当前网页回复以下校验码，保留完整字符：' + marker);
    await browser.locator('#chat-send').click();
    const turn = '.chat-turn:has(.chat-message.user .chat-body:has-text("' + marker + '"))';
    const reply = browser.locator(turn + ' .chat-message.assistant[data-source="web"] .chat-body:has-text("' + marker + '")');
    await expect(reply).toBeVisible({ timeout: 75_000 });
    await browser.locator(turn + ' .chat-turn-link').click();
    await expect(browser.locator('#trace-tree .execution-node').first()).toBeVisible();
    await browser.reload();
    await expect(reply).toBeVisible();
  });

  test('线上沙箱导出文件，用户从当前网页回合下载原始字节', { session: 'joule-admin' }, async ({ browser }) => {
    test.skip(Boolean(process.env.JOULE_E2E_LOCAL_ORIGIN), '本地 workerd 没有容器引擎');
    test.setTimeout(180_000);
    await requireModel();
    await inSandbox(admin, 'scratch', async (id: string) => {
      const marker = 'joule-file-' + randomUUID(), name = marker + '.txt';
      await browser.locator('button[data-view="chat"]').click();
      await browser.locator('#chat-input').fill(
        '请在指定的 Scratch 沙箱执行。bash 和 send_file 均须指定 sandboxId="' + id + '"。用 bash 在 /out 写入文件 ' + name + '，文件内容只有 ' + marker
        + '，没有换行。请用 send_file 将导出的文件发到当前网页对话。',
      );
      await browser.locator('#chat-send').click();
      const attachment = browser.locator('.chat-message[data-source="web"] button[aria-label="下载 ' + name + '"]');
      await expect(attachment).toBeVisible({ timeout: 145_000 });
      const file = await browser.waitForDownload(() => attachment.click());
      assert.equal(file.suggestedFilename, name);
      assert.deepEqual(await readFile(file.absolutePath), Buffer.from(marker));
    });
  });

  test('创建承诺并完成，重新载入后保留完成状态', { session: 'joule-admin' }, async ({ browser }) => {
    const title = 'e2e-' + randomUUID();
    await Promise.all([
      browser.waitForResponse({ method: 'GET', url: '**/admin/mind/commitments' }),
      browser.goto('/admin/#v=memory/memory-mind'),
    ]);
    const cardSelector = '#mind-commitments-list [data-commitment-id]:has(.mono:text-is("' + title + '"))';
    const card = browser.locator(cardSelector);

    await expect(browser.locator('#com-drawer summary')).toBeVisible();
    if (await browser.locator('#com-drawer:not([open])').count()) {
      await browser.locator('#com-drawer summary').click();
    }
    await browser.locator('#com-add-in').fill(title);
    await browser.locator('#com-save-btn').click();
    await expect(browser.locator('#status')).toContainText('承诺已创建');
    await expect(card).toBeVisible();
    await browser.locator(cardSelector + ' button:text-is("完成")').click();
    await expect(browser.locator('#status')).toContainText('承诺已标记完成');
    await expect(card).toContainText('已完成');
    await browser.reload();
    await expect(card).toContainText('已完成');
  });
});

test('上传附件，凭返回的引用下载并逐字节核对', async () => {
  // 内容寻址，固定夹具在同一桶重复执行只占用一个对象。
  const payload = 'Joule E2E 附件\n', path = '/media/assets/e2e';
  const upload = await request(path + '?name=joule-e2e.txt', {
    method: 'POST', headers: { ...authorization, 'Content-Type': 'text/plain' }, body: payload,
  });
  assert.equal(upload.status, 201);
  const ref = await upload.json();
  assert.equal(ref.sha256, createHash('sha256').update(payload).digest('hex'));
  assert.equal(ref.bytes, Buffer.byteLength(payload));
  assert.match(ref.id, /^[a-f0-9]{64}$/);
  const download = await request(path + '/' + ref.id, { headers: authorization });
  assert.equal(download.status, 200);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), Buffer.from(payload));
  assert.equal((await request(path + '/' + ref.id)).status, 401);
});

test('写入私有记忆，检索后遗忘', async () => {
  const path = '/admin/mind/memories';
  const text = '发布验收 ' + randomUUID().replaceAll('-', '').slice(0, 12);
  const memory = await admin(path, 'POST', { domain: 'owner', visibility: 'owner_private', kind: 'fact', text });
  assert.match(memory.id, /^[a-f0-9-]{36}$/);
  try {
    const list = await admin(path + '?q=' + encodeURIComponent(text));
    assert.ok(list.items.some((m: { id: string; text: string }) => m.id === memory.id && m.text === text));
  } finally {
    assert.equal((await admin(path + '/' + memory.id, 'DELETE')).status, 'forgotten');
  }
});

test('子任务写入 LayerFS 并回报，重启后由新子任务读回', async () => {
  test.skip(Boolean(process.env.JOULE_E2E_LOCAL_ORIGIN), '本地 workerd 没有容器引擎');
  test.setTimeout(300_000);
  await requireModel();
  await verifyLayerfs(admin);
  assert.equal((await admin('/admin/health')).commit, commit, '验收期间版本已变化');
});
