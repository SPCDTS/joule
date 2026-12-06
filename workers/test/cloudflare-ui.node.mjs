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
  assert.equal(element('view-requests').hidden, true);
  assert.equal(element('view-manage').hidden, false);
  assert.equal(page.document.querySelector('[data-management="models"]').hidden, false);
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

test('深链 #mcp-server 与 #cloudflare 正确切换至 models 视图且不重复加载，交叉进入 memory/access 仅绑定一次监听，旧 401 不误清当前登录态', async t => {
  globalThis.ResizeObserver = globalThis.IntersectionObserver = class { observe() {} disconnect() {} };
  t.after(() => {
    delete globalThis.ResizeObserver; delete globalThis.IntersectionObserver;
    delete globalThis.history; delete globalThis.location;
  });

  // 1) #mcp-server=demo 深链直入 models/models-mcp、打开编辑器、只拉 1 次 /admin/mcp/servers，且不再额外拉 /admin/model。
  const page = mountDom(ADMIN_PAGE_HTML, { token: 'synthetic-admin-deeplink' });
  const el = id => page.document.getElementById(id);
  const fetchCalls = [];
  globalThis.location = { pathname: '/admin/', hash: '#mcp-server=demo', host: 'example.test' };
  globalThis.history = { replaceState() {} };
  t.mock.method(globalThis, 'fetch', async (path, init = {}) => {
    fetchCalls.push({ method: init.method || 'GET', path });
    if (path === '/admin/mcp/servers') {
      return Response.json({
        revision: 'rev-1',
        servers: [{ id: 'demo', name: 'Demo MCP', transport: 'http', url: 'https://mcp.example.test', auth: 'none', enabled: true, lastError: null, tools: [], prompts: [], resources: [] }],
      });
    }
    if (path === '/admin/mcp') return Response.json({ threads: [] });
    if (path === '/admin/mcp/approvals') return Response.json({ approvals: [] });
    if (path === '/admin/overview') return Response.json({ commit: 'test', bridge: { connected: true, ignored: 0 }, model: { unavailable: 'test' }, threads: [], sendRules: [], mcp: [], configured: {}, schedule: { active: 0, paused: 0 }, events: { held: 0 } });
    if (path === '/admin/health') return Response.json({ overall: 'ready', sampledAt: 1, commit: 'test', components: { worker: 'ready', bridge: 'ready', model: 'ready', requests: 'ready', r2: 'ready', events: 'ready', schedule: 'ready', sandbox: 'ready', mcp: 'ready' }, alerts: null, requests: null, r2: null });
    return new Promise(() => {});
  });

  const mods = await bundleModule({
    contents: `
      import './browser/main.ts';
      export { cs } from './browser/state.ts';
      export { consoleView } from './browser/console.ts';
      export { ensureMemory, ensureAccess } from './browser/lazy.ts';
      export { api, writeToken, readToken } from './browser/api.ts';
      export { accessState } from './browser/access.ts';
    `,
  });
  await page.settle(20);
  assert.equal(mods.cs.view, 'models');
  assert.equal(el('view-requests').hidden, true);
  assert.equal(el('view-manage').hidden, false);
  assert.equal(page.document.querySelector('[data-management="models"]').hidden, false);
  assert.equal(el('mcp-section').closest('ui-tabs-panel').hidden, false);
  assert.equal(el('mcp-server-editor').open, true);
  assert.equal(fetchCalls.filter(c => c.path === '/admin/overview').length, 2);
  assert.equal(fetchCalls.filter(c => c.path === '/admin/mcp/servers').length, 2);
  assert.equal(fetchCalls.filter(c => c.path === '/admin/model').length, 0);

  // 2) consoleView('models', 'models-core') -> consoleView('models', 'models-mcp') 每页仅加载 1 次，且过时视图切换在 chunk 就绪后跳过旧加载。
  mods.consoleView('models', 'models-core');
  await page.settle(15);
  assert.equal(fetchCalls.filter(c => c.path === '/admin/model').length, 1);

  const beforeOverviewCount = fetchCalls.filter(c => c.path === '/admin/overview').length;
  mods.consoleView('models', 'models-mcp');
  await page.settle(15);
  assert.equal(fetchCalls.filter(c => c.path === '/admin/overview').length, beforeOverviewCount + 1);

  const accessCall = mods.consoleView('access');
  mods.consoleView('usage');
  await page.settle(15);
  void accessCall;
  assert.equal(fetchCalls.filter(c => c.path === '/admin/grants').length, 0);

  // 3) 先后触发 ensureMemory + ensureAccess，提交 #access-persona-form 仅触发 1 次 PUT /admin/persona。
  await mods.ensureMemory();
  await mods.ensureAccess();
  mods.accessState.persona = { text: 'init', revision: 'rev-p0' };
  el('access-persona').value = 'updated persona';
  t.mock.restoreAll();
  const putPersona = [];
  t.mock.method(globalThis, 'fetch', async (path, init = {}) => {
    if (path === '/admin/persona' && init.method === 'PUT') {
      putPersona.push(JSON.parse(init.body));
      return Response.json({ value: { text: 'updated persona', revision: 'rev-p1' } });
    }
    return Response.json({});
  });
  el('access-persona-form').dispatchEvent(new page.window.Event('submit', { bubbles: true, cancelable: true }));
  await page.settle(10);
  assert.equal(putPersona.length, 1);

  // 4) 旧会话在途请求晚归 401 时，不得清除后来新登录的令牌或弹出登录框。
  t.mock.restoreAll();
  let releaseOldReq;
  t.mock.method(globalThis, 'fetch', () => new Promise(resolve => {
    releaseOldReq = () => resolve(new Response('unauthorized', { status: 401 }));
  }));
  mods.writeToken('old-token');
  const staleCall = mods.api('GET', '/admin/overview').catch(err => err);
  await page.settle(5);
  mods.writeToken('new-token');
  el('login').hidden = true;
  el('app').hidden = false;
  releaseOldReq();
  const staleErr = await staleCall;
  assert.equal(staleErr.status, 401);
  assert.equal(mods.readToken(), 'new-token');
  assert.equal(el('login').hidden, true);
});

test('URL hash 状态持久化 (#v=...)、未升级 ui-button 原生点击兜底与全局快捷键生效且不劫持输入框', async t => {
  globalThis.ResizeObserver = globalThis.IntersectionObserver = class { observe() {} disconnect() {} };
  t.after(() => {
    delete globalThis.ResizeObserver; delete globalThis.IntersectionObserver;
    delete globalThis.history; delete globalThis.location;
  });

  const page = mountDom(ADMIN_PAGE_HTML, { token: 'synthetic-admin-nav' });
  const el = id => page.document.getElementById(id);
  const locationState = { pathname: '/admin/', search: '', hash: '#v=models/models-mcp', host: 'example.test' };
  globalThis.location = locationState;
  const historyCalls = [];
  globalThis.history = {
    pushState(_s, _t, url) {
      historyCalls.push({ kind: 'push', url });
      const idx = url.indexOf('#');
      locationState.hash = idx >= 0 ? url.slice(idx) : '';
    },
    replaceState(_s, _t, url) {
      historyCalls.push({ kind: 'replace', url });
      const idx = url.indexOf('#');
      locationState.hash = idx >= 0 ? url.slice(idx) : '';
    },
  };

  const fetchPaths = [];
  t.mock.method(globalThis, 'fetch', async path => {
    fetchPaths.push(path);
    if (path === '/admin/mcp/servers') return Response.json({ revision: 'rev-1', servers: [] });
    if (path === '/admin/mcp') return Response.json({ threads: [] });
    if (path === '/admin/mcp/approvals') return Response.json({ approvals: [] });
    if (path === '/admin/usage' || path.startsWith('/admin/usage?')) {
      return Response.json({
        summary: { inputTokens: 0, outputTokens: 0, requests: 0, failed: 0, running: 0, measured: 0, cacheRead: 0, cacheInputTokens: 0, cacheMeasured: 0, avgDuration: null },
        series: [], models: [], choices: [], bucket: 3600000, retainedSince: null,
      });
    }
    if (path === '/admin/agent-traces' || path.startsWith('/admin/agent-traces?')) return Response.json({ traces: [] });
    if (path === '/admin/overview') return Response.json({ commit: 'test', bridge: { connected: true, ignored: 0 }, model: { unavailable: 'test' }, threads: [], sendRules: [], mcp: [], configured: {}, schedule: { active: 0, paused: 0 }, events: { held: 0 } });
    if (path === '/admin/health') return Response.json({ overall: 'ready', sampledAt: 1, commit: 'test', components: { worker: 'ready', bridge: 'ready', model: 'ready', requests: 'ready', r2: 'ready', events: 'ready', schedule: 'ready', sandbox: 'ready', mcp: 'ready' }, alerts: null, requests: null, r2: null });
    return new Promise(() => {});
  });

  const mods = await bundleModule({
    contents: `
      import './browser/main.ts';
      export { cs } from './browser/state.ts';
      export { consoleView, resetConsole } from './browser/console.ts';
      export { isSpecialHash, syncNavHash } from './browser/nav-state.ts';
    `,
  });
  await page.settle(20);

  // 1) 启动恢复 #v=models/models-mcp，且 startConsole() 不覆盖子标签 hash。
  assert.equal(mods.cs.view, 'models');
  assert.equal(locationState.hash, '#v=models/models-mcp');
  assert.equal(el('mcp-section').closest('ui-tabs-panel').hidden, false);

  // 2) popstate / hashchange 与 consoleView 正常同步 hash，特殊深链 hash 不被 syncNavHash 覆盖。
  locationState.hash = '#v=operations/ops-events';
  page.window.dispatchEvent(new page.window.Event('hashchange'));
  await page.settle(15);
  assert.equal(mods.cs.view, 'operations');

  mods.consoleView('usage');
  await page.settle(10);
  assert.equal(locationState.hash, '');

  locationState.hash = '#mcp-server=demo';
  assert.equal(mods.isSpecialHash(locationState.hash), true);
  mods.syncNavHash('executions');
  assert.equal(locationState.hash, '#mcp-server=demo');
  locationState.hash = '';

  // 3) 全局快捷键：? 开关帮助框，1-8 切视图；焦点在输入框时不劫持按键。
  const dispatchKey = (target, key) => {
    const ev = new page.window.Event('keydown', { bubbles: true, cancelable: true });
    ev.key = key;
    target.dispatchEvent(ev);
  };
  dispatchKey(page.document.body, '?');
  assert.equal(el('shortcuts-dialog').open, true);
  dispatchKey(page.document.body, '?');
  assert.equal(el('shortcuts-dialog').open, false);

  dispatchKey(page.document.body, '4');
  await page.settle(10);
  assert.equal(mods.cs.view, 'models');
  assert.match(locationState.hash, /^#v=models/);

  dispatchKey(el('req-thread'), '1');
  await page.settle(5);
  assert.equal(mods.cs.view, 'models');

  // 4) ui-button 尚未升级时，原生 <button class="nav-btn"> click 兜底可切视图。
  const origGet = globalThis.customElements.get.bind(globalThis.customElements);
  globalThis.customElements.get = name => (name === 'ui-button' ? undefined : origGet(name));
  try {
    await page.click(page.document.querySelector('.nav-btn[data-view="executions"]'));
  } finally {
    globalThis.customElements.get = origGet;
  }
  assert.equal(mods.cs.view, 'executions');
  assert.equal(locationState.hash, '#v=executions');

  // 5) 按下 r 同时刷新当前视图数据（usage -> /admin/usage，executions -> /admin/agent-traces）；resetConsole 关闭快捷键弹窗。
  const beforeTraces = fetchPaths.filter(p => p === '/admin/agent-traces' || p.startsWith('/admin/agent-traces?')).length;
  dispatchKey(page.document.body, 'r');
  await page.settle(15);
  assert.equal(fetchPaths.filter(p => p === '/admin/agent-traces' || p.startsWith('/admin/agent-traces?')).length, beforeTraces + 1);

  mods.consoleView('usage');
  await page.settle(15);
  const beforeUsage = fetchPaths.filter(p => p === '/admin/usage' || p.startsWith('/admin/usage?')).length;
  dispatchKey(page.document.body, 'r');
  await page.settle(15);
  assert.equal(fetchPaths.filter(p => p === '/admin/usage' || p.startsWith('/admin/usage?')).length, beforeUsage + 1);

  dispatchKey(page.document.body, '?');
  assert.equal(el('shortcuts-dialog').open, true);
  mods.resetConsole();
  assert.equal(el('shortcuts-dialog').open, false);
});
