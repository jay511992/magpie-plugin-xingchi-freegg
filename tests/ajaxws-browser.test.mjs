import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAjaxwsPlugin } from '../ajaxws.mjs';
import { cdpCommand, cdpEvaluate } from '../browser.mjs';

const panelToken = 'fixture-panel-access';
const refreshCookie = 'fixture-refresh-cookie';
const modelKey = 'fixture-model-key';

function bundle(overrides = {}) {
  return { access_token: panelToken, token_type: 'Bearer', access_expires_at: Math.floor(Date.now() / 1000) + 900,
    user: { id: 51, username: 'fixture-user', role: 1 },
    session: { sid: 'fixture-session', current: true, expires_at: Math.floor(Date.now() / 1000) + 86400 }, ...overrides };
}

async function fixture(options = {}) {
  const calls = [];
  let closed = false;
  let cookieReads = 0;
  const browser = {
    isActive: () => !closed,
    async command(method, params) {
      calls.push({ method, params });
      if (options.commandError) throw new Error('fixture CDP connection failed');
      if (method === 'Network.getCookies') return { cookies: [{ name: 'new_api_refresh',
        value: options.cookies?.[cookieReads++] ?? refreshCookie,
        domain: 'ai.ajaxws.xyz', path: '/api/user/auth', secure: true, httpOnly: true }] };
      return {};
    },
    async close() { closed = true; calls.push({ method: 'close' }); },
  };
  const plugin = await createAjaxwsPlugin({}, {}, {
    async openBrowserSession(url, settings) {
      calls.push({ method: 'open', url, settings });
      if (options.waitForBrowser) await options.waitForBrowser;
      return browser;
    },
    async fetchImpl(url, init) {
      const path = new URL(url).pathname;
      if (path === '/api/token/' || path === '/api/token/7') {
        assert.equal(init.headers.authorization, `Bearer ${panelToken}`);
        assert.equal(init.headers.cookie, undefined);
        calls.push({ method: path === '/api/token/' ? 'token-list' : 'token-key', init });
        if (options.tokenStatus) return Response.json({ success: false }, { status: options.tokenStatus });
        return Response.json({ success: true, data: path === '/api/token/'
          ? { items: options.discoverKey ? [{ id: 7, status: 1, group: 'default', key: 'masked***' }] : [], total: options.discoverKey ? 1 : 0 }
          : { key: modelKey } });
      }
      assert.equal(new URL(url).href, 'https://ai.ajaxws.xyz/api/user/auth/refresh');
      calls.push({ method: 'refresh', init });
      assert.equal(closed, true, 'browser must close before rotating its refresh cookie');
      if (options.refreshError) throw new TypeError('fixture refresh connection lost');
      return Response.json({ success: true, data: bundle(options.bundle) }, { status: options.status ?? 200,
        headers: options.noCookie ? {} : { 'set-cookie': 'new_api_refresh=fixture-rotated-cookie; Path=/api/user/auth; HttpOnly; Secure; SameSite=Strict' } });
    },
  });
  const method = plugin.auth.methods.find(value => value.type === 'oauth');
  return { plugin, method, calls, browser };
}

test('AjaxWS browser login takes over a fresh session without a security access token', async () => {
  const f = await fixture();
  assert.ok(f.method, 'browser sign-in must be offered');
  const login = await f.method.authorize({ apiKey: modelKey });
  assert.equal(login.opened, true);
  assert.equal(login.method, 'auto');
  const result = await login.callback();
  assert.equal(result.type, 'success');
  assert.equal(result.panelToken, panelToken);
  assert.equal(result.refresh, 'fixture-rotated-cookie');
  assert.equal(result.key, modelKey);
  assert.equal(result.metadata.externalId, '51');
  assert.equal(result.metadata.ajaxwsSessionId, 'fixture-session');
  assert.ok(result.expires > Date.now());
  assert.deepEqual(f.calls.map(value => value.method), ['open', 'Network.getCookies', 'Page.setWebLifecycleState', 'Network.getCookies', 'close', 'refresh']);
  assert.equal(f.calls[0].url, 'https://ai.ajaxws.xyz/profile');
  const request = f.calls.at(-1).init;
  assert.equal(request.method, 'POST');
  assert.equal(request.headers.cookie, `new_api_refresh=${refreshCookie}`);
  assert.equal(request.headers.origin, 'https://ai.ajaxws.xyz');
  assert.equal(request.headers.authorization, undefined);
});

test('AjaxWS browser login discovers the existing model key without asking the user to copy it', async () => {
  const f = await fixture({ discoverKey: true });
  const result = await (await f.method.authorize({})).callback();
  assert.equal(result.type, 'success');
  assert.equal(result.key, modelKey);
  assert.equal(result.access, modelKey);
  assert.equal(result.panelToken, panelToken);
  assert.equal(result.refresh, 'fixture-rotated-cookie');
  assert.equal(result.metadata.checkinOnly, false);
  assert.deepEqual(f.calls.slice(-3).map(value => value.method), ['refresh', 'token-list', 'token-key']);
});

test('AjaxWS refresh discovers a missing model key and retains the newly rotated panel credentials', async () => {
  const f = await fixture({ discoverKey: true });
  await f.browser.close();
  const result = await f.plugin.auth.refresh({ type: 'oauth', access: panelToken, panelToken, refresh: refreshCookie,
    metadata: { externalId: '51', ajaxwsSessionId: 'fixture-session', checkinOnly: true } });
  assert.equal(result.key, modelKey);
  assert.equal(result.access, modelKey);
  assert.equal(result.panelToken, panelToken);
  assert.equal(result.refresh, 'fixture-rotated-cookie');
  assert.equal(result.metadata.checkinOnly, false);
});

test('AjaxWS ordinary model-key discovery failure does not discard a rotated login session', async () => {
  const f = await fixture({ tokenStatus: 500 });
  await f.browser.close();
  const result = await f.plugin.auth.refresh({ type: 'oauth', access: panelToken, panelToken, refresh: refreshCookie,
    metadata: { externalId: '51', ajaxwsSessionId: 'fixture-session', checkinOnly: true } });
  assert.equal(result.key, undefined);
  assert.equal(result.panelToken, panelToken);
  assert.equal(result.refresh, 'fixture-rotated-cookie');
  assert.equal(result.metadata.checkinOnly, true);
  assert.match(result.metadata.ajaxwsModelError, /模型.*读取失败/);
  assert.equal(f.calls.filter(value => value.method === 'refresh').length, 1);
  assert.equal(f.calls.filter(value => value.method === 'token-list').length, 1);
});

test('AjaxWS browser login rejects incomplete session bundles or missing rotated cookies', async () => {
  for (const options of [{ noCookie: true }, { bundle: { token_type: 'other' } },
    { bundle: { access_expires_at: 1 } }, { bundle: { user: { id: 0 } } },
    { bundle: { session: { sid: '', current: true } } },
    { bundle: { session: { sid: 'fixture-session', current: true } } },
    { bundle: { session: { sid: 'fixture-session', current: true, expires_at: 'invalid' } } }]) {
    const f = await fixture(options);
    assert.ok(f.method, 'browser sign-in must be offered');
    const result = await (await f.method.authorize({})).callback();
    assert.equal(result.type, 'failed');
    assert.equal(f.calls.filter(value => value.method === 'refresh').length, 1);
    assert.doesNotMatch(result.error, /fixture-refresh-cookie|fixture-rotated-cookie/);
  }
});

test('AjaxWS browser login uses the final cookie after freezing and supports panel-only accounts', async () => {
  const f = await fixture({ cookies: ['fixture-before-freeze', 'fixture-after-freeze'] });
  const result = await (await f.method.authorize({})).callback();
  assert.equal(result.type, 'success');
  assert.equal(result.key, undefined);
  assert.equal(result.access, panelToken);
  assert.equal(result.metadata.checkinOnly, true);
  assert.equal(f.calls.find(value => value.method === 'refresh').init.headers.cookie, 'new_api_refresh=fixture-after-freeze');
  assert.deepEqual(f.calls.find(value => value.method === 'Page.setWebLifecycleState').params, { state: 'frozen' });
});

test('AjaxWS browser login cancellation closes the temporary browser without refreshing', async () => {
  const f = await fixture();
  assert.ok(f.method, 'browser sign-in must be offered');
  const controller = new AbortController();
  const login = await f.method.authorize({}, { signal: controller.signal });
  controller.abort();
  const result = await login.callback();
  assert.equal(result.type, 'failed');
  assert.match(result.error, /取消/);
  assert.equal(f.calls.filter(value => value.method === 'close').length, 1);
  assert.equal(f.calls.filter(value => value.method === 'refresh').length, 0);
});

test('AjaxWS browser startup cancellation closes the window even without a callback', async () => {
  let releaseBrowser;
  const waitForBrowser = new Promise(resolve => { releaseBrowser = resolve; });
  const f = await fixture({ waitForBrowser });
  const controller = new AbortController();
  const pending = f.method.authorize({}, { signal: controller.signal });
  controller.abort();
  releaseBrowser();
  const result = await pending;
  assert.equal(result.type, 'failed');
  assert.match(result.error, /取消/);
  assert.equal(f.calls.filter(value => value.method === 'close').length, 1);
  assert.equal(f.calls.filter(value => value.method === 'refresh').length, 0);
});

test('AjaxWS browser login closes cleanly when the user closes the window or CDP fails', async () => {
  for (const options of [{}, { commandError: true }]) {
    const f = await fixture(options);
    const login = await f.method.authorize({});
    if (!options.commandError) await f.browser.close();
    const result = await login.callback();
    assert.equal(result.type, 'failed');
    assert.equal(f.calls.filter(value => value.method === 'refresh').length, 0);
    assert.ok(f.calls.some(value => value.method === 'close'));
  }
});

test('AjaxWS refresh preserves the model key and account while rotating the website session', async () => {
  const f = await fixture();
  await f.browser.close();
  const auth = { type: 'oauth', key: modelKey, access: modelKey, panelToken: 'old-panel', refresh: refreshCookie,
    metadata: { externalId: '51', ajaxwsSessionId: 'fixture-session', checkinOnly: false, ajaxwsCheckin: { day: '2026-12-09' } } };
  const result = await f.plugin.auth.refresh(auth);
  assert.equal(result.panelToken, panelToken);
  assert.equal(result.refresh, 'fixture-rotated-cookie');
  assert.equal(result.key, modelKey);
  assert.equal(result.access, modelKey);
  assert.deepEqual(result.metadata.ajaxwsCheckin, auth.metadata.ajaxwsCheckin);
  assert.equal(f.calls.at(-1).init.headers['x-auth-session'], 'fixture-session');
});

test('AjaxWS refresh rejects another identity or session and expired authentication without retrying', async () => {
  for (const options of [{ bundle: { user: { id: 52, username: 'another' } } },
    { bundle: { session: { sid: 'another-session', current: true, expires_at: Math.floor(Date.now() / 1000) + 86400 } } }, { status: 401 }]) {
    const f = await fixture(options);
    await f.browser.close();
    await assert.rejects(f.plugin.auth.refresh({ refresh: refreshCookie, metadata: {
      externalId: '51', ajaxwsSessionId: 'fixture-session' } }));
    assert.equal(f.calls.filter(value => value.method === 'refresh').length, 1);
  }
});

test('AjaxWS refresh failures invalidate the sign-in so the host cannot repeat a rotated session request', async () => {
  for (const options of [{ refreshError: true }, { status: 500 }, { noCookie: true },
    { bundle: { access_expires_at: 1 } }]) {
    const f = await fixture(options);
    await f.browser.close();
    await assert.rejects(f.plugin.auth.refresh({ refresh: refreshCookie, metadata: {
      externalId: '51', ajaxwsSessionId: 'fixture-session' } }), error => error.signIn === 'expired');
    assert.equal(f.calls.filter(value => value.method === 'refresh').length, 1);
  }
});

test('CDP evaluation preserves its result and fatal JavaScript exception contract', async () => {
  let reply;
  let method = 'Runtime.evaluate';
  let params = { expression: 'fixture expression', returnByValue: true };
  class Socket {
    constructor() { queueMicrotask(() => this.onopen()); }
    send(message) {
      const request = JSON.parse(message);
      assert.equal(request.method, method);
      assert.deepEqual(request.params, params);
      queueMicrotask(() => this.onmessage({ data: JSON.stringify({ id: 1, result: reply }) }));
    }
    close() {}
  }
  reply = { result: { value: { user: 'fixture' } } };
  assert.deepEqual(await cdpEvaluate('ws://fixture', 'fixture expression', 1000, Socket), { user: 'fixture' });
  reply = { exceptionDetails: { text: 'fixture evaluation failed' } };
  await assert.rejects(cdpEvaluate('ws://fixture', 'fixture expression', 1000, Socket), error => error.fatal === true);
  method = 'Network.getCookies';
  params = { urls: ['https://ai.ajaxws.xyz/'] };
  reply = { cookies: [{ name: 'fixture' }] };
  assert.deepEqual(await cdpCommand('ws://fixture', method, params, 1000, Socket), reply);
});
