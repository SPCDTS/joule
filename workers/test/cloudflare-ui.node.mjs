import { test } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_PAGE_HTML } from "../src/admin/app.generated.ts";
import { bundleModule, mountDom } from "./browser-harness.mjs";

test('管理台启动后仍显示失败原因，展开时加载 Cloudflare 授权，仅接受本标签页的回调', async t => {
  const page = mountDom(ADMIN_PAGE_HTML, { token:'synthetic-admin' });
  globalThis.ResizeObserver = globalThis.IntersectionObserver = class { observe() {} disconnect() {} };
  t.after(() => { delete globalThis.ResizeObserver; delete globalThis.IntersectionObserver; });
  const element = id => page.document.getElementById(id);
  const calls = [], rewrites = [], exchanges = [];
  globalThis.location = { pathname:'/admin/', hash:'#cloudflare?state=other&code=sample' };
  globalThis.history = { replaceState: (_a,_b,path) => { rewrites.push(path); location.hash = ''; } };
  t.mock.method(globalThis, 'fetch', async (path, init) => {
    calls.push(path);
    if (path === '/admin/cloudflare/complete') {
      exchanges.push(JSON.parse(init.body));
      return Response.json({ available:true, domain:'example.test', scopes:[], reauth:false });
    }
    if (path === '/admin/cloudflare') return Response.json({ available:true, domain:null, scopes:[], reauth:false });
    return new Promise(() => {}); // 其他面板的数据与本次启动回归无关。
  });
  // linkedom 没有原生 details.open 的 toggle 派发。
  const editor = element('cloudflare-editor');
  Object.defineProperty(editor,'open',{get:()=>editor.hasAttribute('open'),set:open=>{
    editor.toggleAttribute('open',open); editor.dispatchEvent(new page.window.Event('toggle'));
  }});
  sessionStorage.setItem('joule-cloudflare-state','expected');
  const { completeCloudflareLogin } = await bundleModule({contents: "import './browser/main.ts'; export { completeCloudflareLogin } from './browser/cloudflare.ts';"});
  await page.settle();
  assert.deepEqual(rewrites,['/admin/']); assert.ok(editor.open);
  assert.equal(element('mcp-section').closest('ui-tabs-panel').hidden, false);
  assert.equal(element('model-section').closest('ui-tabs-panel').hidden, true);
  assert.equal(page.document.querySelector('ui-tabs-tab[value="models-mcp"] button')?.getAttribute('aria-selected'), 'true');
  assert.equal(element('status').hidden,false); assert.match(element('status').textContent,/授权未完成/);
  assert.equal(calls.filter(p=>p==='/admin/cloudflare').length,1);
  assert.ok(!calls.some(p=>p.endsWith('/complete')));

  await page.click(page.document.querySelector('ui-tabs-tab[value="models-core"] button'));
  assert.equal(element('mcp-section').closest('ui-tabs-panel').hidden, true);

  t.mock.timers.enable({apis:['setTimeout']});
  location.hash = '#cloudflare?state=expected&code=sample';
  sessionStorage.setItem('joule-cloudflare-state','expected');
  await completeCloudflareLogin();
  assert.deepEqual(exchanges,[{state:'expected',code:'sample'}]);
  assert.equal(element('mcp-section').closest('ui-tabs-panel').hidden, false);
  assert.equal(page.document.querySelector('ui-tabs-tab[value="models-mcp"] button')?.getAttribute('aria-selected'), 'true');
  assert.match(element('status').textContent,/example.test/);
  assert.equal(element('status').className,'status-line info');
  t.mock.timers.tick(6000);
  assert.equal(element('status').hidden,true);
  assert.equal(sessionStorage.getItem('joule-admin-token'), 'synthetic-admin');
  assert.equal(sessionStorage.getItem('joule-cloudflare-state'),null);
  delete globalThis.history; delete globalThis.location;
});

test('管理台登录走 HttpOnly 会话端点且不持久化明文口令，新标签页自动恢复并完成回调', async t => {
  globalThis.ResizeObserver = globalThis.IntersectionObserver = class { observe() {} disconnect() {} };
  t.after(() => {
    delete globalThis.ResizeObserver; delete globalThis.IntersectionObserver;
    delete globalThis.history; delete globalThis.location;
  });

  // 1) 未持有票据打开管理台：GET /admin/session 返回 401 -> 停留登录框；输错口令提示错误；输对口令下发 HttpOnly 会话且不写入 sessionStorage。
  const page1 = mountDom(ADMIN_PAGE_HTML);
  const el1 = id => page1.document.getElementById(id);
  globalThis.location = { pathname: '/admin/', hash: '', host: 'example.test' };
  globalThis.history = { replaceState() {} };
  const requests1 = [];
  let cookieIssued = false;
  t.mock.method(globalThis, 'fetch', async (path, init = {}) => {
    const method = init.method || 'GET';
    requests1.push({ path, method, headers: { ...(init.headers || {}) }, credentials: init.credentials, body: init.body });
    if (path === '/admin/session' && method === 'GET') {
      return cookieIssued
        ? Response.json({ ok: true, session: 'sid-1' })
        : new Response('unauthorized', { status: 401 });
    }
    if (path === '/admin/session' && method === 'POST') {
      const payload = JSON.parse(init.body);
      if (payload.token !== 'correct-admin-secret') return new Response('unauthorized', { status: 401 });
      cookieIssued = true;
      return Response.json({ ok: true, session: 'sid-1' });
    }
    if (path === '/admin/session' && method === 'DELETE') {
      cookieIssued = false;
      return Response.json({ ok: true });
    }
    return new Promise(() => {});
  });

  await bundleModule({ contents: "import './browser/main.ts'; export const tab = 1;" });
  await page1.settle();
  assert.equal(el1('login').hidden, false);
  assert.equal(el1('app').hidden, true);
  assert.equal(requests1[0]?.path, '/admin/session');
  assert.equal(requests1[0]?.credentials, 'same-origin');
  assert.equal(requests1[0]?.headers['X-Joule-Admin'], '1');

  el1('login-token').value = 'wrong-secret';
  el1('login-form').dispatchEvent(new page1.window.Event('submit', { bubbles: true, cancelable: true }));
  await page1.settle();
  assert.equal(el1('login').hidden, false);
  assert.equal(el1('app').hidden, true);
  assert.match(el1('login-message').textContent, /口令无效或已失效/);
  assert.equal(sessionStorage.getItem('joule-admin-token'), null);

  el1('login-token').value = 'correct-admin-secret';
  el1('login-form').dispatchEvent(new page1.window.Event('submit', { bubbles: true, cancelable: true }));
  await page1.settle();
  assert.equal(el1('login').hidden, true);
  assert.equal(el1('app').hidden, false);
  assert.equal(sessionStorage.getItem('joule-admin-token'), null);

  const overviewReq = requests1.find(r => r.path === '/admin/overview');
  assert.ok(overviewReq, '登录成功后应携带同源凭据拉取概览');
  assert.equal(overviewReq.credentials, 'same-origin');
  assert.equal(overviewReq.headers['X-Joule-Admin'], '1');
  assert.equal(overviewReq.headers.Authorization, undefined);

  await page1.click(el1('logout'));
  assert.equal(el1('login').hidden, false);
  assert.equal(el1('app').hidden, true);
  assert.match(el1('login-message').textContent, /已登出/);
  assert.ok(requests1.some(r => r.path === '/admin/session' && r.method === 'DELETE' && r.headers['X-Joule-Admin'] === '1'));

  // 2) 新标签页 / 新空间在无 sessionStorage 令牌时自动通过 GET /admin/session 恢复会话，并完成 OAuth 回调。
  t.mock.restoreAll();
  const page2 = mountDom(ADMIN_PAGE_HTML);
  const el2 = id => page2.document.getElementById(id);
  const exchanges = [];
  globalThis.location = { pathname: '/admin/', hash: '#cloudflare?state=expected&code=sample', host: 'example.test' };
  globalThis.history = { replaceState: () => { location.hash = ''; } };
  sessionStorage.setItem('joule-cloudflare-state', 'expected');
  t.mock.method(globalThis, 'fetch', async (path, init = {}) => {
    if (path === '/admin/session' && (!init.method || init.method === 'GET')) {
      return Response.json({ ok: true, session: 'sid-restored' });
    }
    if (path === '/admin/cloudflare/complete') {
      exchanges.push({ body: JSON.parse(init.body), credentials: init.credentials, csrf: init.headers?.['X-Joule-Admin'], auth: init.headers?.Authorization });
      return Response.json({ available: true, domain: 'restored.test', scopes: [], reauth: false });
    }
    if (path === '/admin/cloudflare') {
      return Response.json({ available: true, domain: 'restored.test', scopes: [], reauth: false });
    }
    return new Promise(() => {});
  });

  await bundleModule({ contents: "import './browser/main.ts'; export const tab = 2;" });
  await page2.settle(20);
  assert.equal(el2('login').hidden, true);
  assert.equal(el2('app').hidden, false);
  assert.equal(sessionStorage.getItem('joule-admin-token'), null);
  assert.deepEqual(exchanges, [{ body: { state: 'expected', code: 'sample' }, credentials: 'same-origin', csrf: '1', auth: undefined }]);
  await page2.click(el2('logout'));
});
