import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createAjaxwsPlugin } from '../ajaxws.mjs';
import { AjaxwsPlugin } from '../index.mjs';

const PANEL_TOKEN = 'fixture-ajaxws-panel-token';
const MODEL_KEY = 'fixture-ajaxws-model-key';

async function fixture(t, initial = {}) {
  const state = {
    requests: [], enabled: true, done: false, quota: 3750000, profileId: 51,
    status: { quota_per_unit: 250000, quota_display_type: 'USD', checkin_enabled: true },
    auth: { type: 'oauth', access: MODEL_KEY, refresh: '', expires: 0,
      panelToken: PANEL_TOKEN, key: MODEL_KEY,
      metadata: { externalId: '51', identityLabel: 'ajaxws-fixture', checkinOnly: false } },
    ...initial,
  };
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) { /* consume request body */ }
    const path = new URL(request.url, 'http://localhost').pathname;
    state.requests.push({ path, method: request.method, authorization: request.headers.authorization });
    const json = (value, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    if (state.cyberAt === path) return json({ err_type: 'cyber_policy', error: {
      code: 'client_not_allowed', message: 'retry with another account',
    } }, 403);
    if (path === '/api/user/self') return json({ success: true,
      data: { id: state.profileId, username: 'ajaxws-fixture', quota: state.quota, used_quota: 250000 } });
    if (path === '/api/status') return json({ success: true, data: state.status });
    if (path === '/api/user/checkin' && request.method === 'GET') return json({ success: true,
      data: { enabled: state.enabled, stats: state.malformed ? {} : { checked_in_today: state.done } } });
    if (path === '/api/user/checkin' && request.method === 'POST') {
      if (state.redirect) {
        response.writeHead(307, { location: 'https://example.invalid/claim' });
        return response.end();
      }
      if (state.unconfirmed) return request.destroy();
      if (state.postCyber) return json({ error: { type: 'cyber_policy', message: '请重试' } }, 400);
      state.done = true;
      return json({ success: true, data: { quota_awarded: 1250000, checkin_date: '2026-12-09' } });
    }
    if (path === '/v1/models') return json({ data: [{ id: 'gpt-fixture' }] });
    if (path === '/v1/responses') return json({ id: 'fixture-response' });
    return json({ error: 'Unexpected fixture endpoint' }, 404);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  let queue = Promise.resolve();
  const auth = {
    async set({ path, body }) {
      assert.equal(path.id, 'ajaxws');
      if (state.saveFails) throw new Error('fixture persistence failure');
      state.auth = structuredClone(body);
    },
    async lock({ path }, work) {
      assert.equal(path.id, 'ajaxws');
      const pending = queue.then(() => work(structuredClone(state.auth)));
      queue = pending.catch(() => {});
      return pending;
    },
  };
  const input = { client: { auth } };
  const options = { baseUrl: 'https://example.invalid/v1', panelBaseUrl: 'https://example.invalid',
    sites: { ajaxws: { panelBaseUrl: origin, baseUrl: `${origin}/v1` } } };
  const dependencies = {
    fetchImpl(target, init) {
      const request = new Request(target, init);
      assert.equal(new URL(request.url).origin, origin, 'fixtures must never contact a real site');
      return fetch(request);
    },
    modelEntry(model, baseUrl) { return { id: model.id, api: { id: model.id, url: baseUrl } }; },
  };
  const restart = () => createAjaxwsPlugin(input, options, dependencies);
  return { plugin: await restart(), state, input, origin, restart,
    getAuth: async () => structuredClone(state.auth),
    posts: () => state.requests.filter(request => request.method === 'POST'),
  };
}

test('AjaxWS is an independent provider with its own default origin', async () => {
  const plugin = await AjaxwsPlugin({}, { baseUrl: 'https://example.invalid/v1' });
  const config = {};
  await plugin.config(config);
  assert.equal(plugin.provider.id, 'ajaxws');
  assert.equal(plugin.auth.provider, 'ajaxws');
  assert.equal(config.provider.ajaxws.api, 'https://ai.ajaxws.xyz/v1');
});

test('AjaxWS existing panel-token compatibility and combined login retain panel credentials', async t => {
  const f = await fixture(t);
  const session = f.plugin.auth.methods.find(method => method.id === 'session');
  assert.ok(f.plugin.auth.methods.some(method => method.type === 'oauth' && method.label.includes('浏览器登录')));
  for (const apiKey of [undefined, MODEL_KEY]) {
    const result = await session.authorize({ accessToken: PANEL_TOKEN, apiKey });
    assert.equal(result.type, 'success');
    assert.equal(result.refresh, '');
    assert.equal(result.panelToken, PANEL_TOKEN);
    assert.equal(result.key, apiKey);
    assert.equal(result.accountId, '51');
    assert.equal(result.metadata.checkinOnly, !apiKey);
  }
  assert.ok(f.state.requests.every(request => request.path === '/api/user/self'));
});

test('AjaxWS rejects invalid input and accepts model-only login without calling the site', async t => {
  const f = await fixture(t);
  const session = f.plugin.auth.methods.find(method => method.id === 'session');
  for (const accessToken of ['', 'token with spaces', '{}']) {
    assert.equal((await session.authorize({ accessToken })).type, 'failed');
  }
  const key = f.plugin.auth.methods.find(method => method.id === 'key');
  assert.equal((await key.authorize({ apiKey: MODEL_KEY })).key, MODEL_KEY);
  assert.equal(f.state.requests.length, 0);
});

test('AjaxWS model-only accounts never use a model key for panel requests', async t => {
  const f = await fixture(t, { auth: { type: 'api', key: MODEL_KEY } });
  await f.plugin.auth.usage(f.getAuth);
  assert.equal((await f.plugin.auth.checkin(f.getAuth)).outcome, 'ineligible');
  assert.equal(f.state.requests.length, 0);
  await f.plugin.provider.models({}, { auth: await f.getAuth() });
  assert.deepEqual(f.state.requests.map(request => request.path), ['/v1/models']);
  assert.equal(f.state.requests[0].authorization, `Bearer ${MODEL_KEY}`);
});

test('AjaxWS panel-only accounts cannot forward their access token to the model API', async t => {
  const f = await fixture(t);
  delete f.state.auth.key;
  f.state.auth.access = PANEL_TOKEN;
  f.state.auth.metadata.checkinOnly = true;
  assert.deepEqual(await f.plugin.provider.models({}, { auth: await f.getAuth() }), {});
  const loader = await f.plugin.auth.loader(f.getAuth);
  assert.equal(loader.apiKey, '');
  await assert.rejects(loader.fetch(`${f.origin}/v1/responses`, { method: 'POST' }), /模型 API Key/);
  assert.equal(f.state.requests.length, 0);
});

test('AjaxWS reads balance and checkin state with the panel token, without submitting a checkin', async t => {
  const f = await fixture(t);
  const usage = await f.plugin.auth.usage(f.getAuth);
  assert.equal(usage.balance, '15.00 USD');
  assert.match(usage.windows.find(window => window.name === '每日签到').display, /今日可签到/);
  assert.equal(f.posts().length, 0);
  assert.ok(f.state.requests.every(request => request.authorization ===
    (request.path === '/api/status' ? undefined : `Bearer ${PANEL_TOKEN}`)));
});

test('AjaxWS currency conversion follows CNY, CUSTOM and raw quota settings and rejects unknown values', async t => {
  const f = await fixture(t);
  for (const [settings, expected] of [
    [{ quota_display_type: 'CNY', usd_exchange_rate: 7.2 }, '108.00 CNY'],
    [{ quota_display_type: 'CUSTOM', custom_currency_exchange_rate: 2, custom_currency_symbol: 'EUR' }, '30.00 EUR'],
    [{ quota_display_type: 'TOKENS' }, '3750000 quota'],
  ]) {
    Object.assign(f.state.status, settings);
    assert.equal((await f.plugin.auth.usage(f.getAuth)).balance, expected);
  }
  f.state.quota = 'unknown';
  const invalid = await f.plugin.auth.usage(f.getAuth);
  assert.ok(invalid.error);
  assert.equal(invalid.balance, undefined);
});

test('AjaxWS parallel checkins share a single POST and subsequent checks do not submit again', async t => {
  const f = await fixture(t);
  const results = await Promise.all([f.plugin.auth.checkin(f.getAuth), f.plugin.auth.checkin(f.getAuth)]);
  assert.ok(results.every(result => result.outcome === 'claimed' && result.credit === 5));
  assert.equal(f.posts().length, 1);
  assert.equal(f.posts()[0].authorization, `Bearer ${PANEL_TOKEN}`);
  assert.equal((await f.plugin.auth.checkin(f.getAuth)).outcome, 'done');
  assert.equal(f.posts().length, 1);
});

test('AjaxWS never submits for checked, disabled, malformed, captcha or mismatched accounts', async t => {
  const f = await fixture(t);
  for (const [patch, outcome] of [
    [{ done: true }, 'done'], [{ done: false, enabled: false }, 'inactive'],
    [{ enabled: true, malformed: true }, 'failed'],
    [{ malformed: false, status: { ...f.state.status, captcha_enabled: true } }, 'captcha'],
    [{ profileId: 52 }, 'failed'],
  ]) {
    Object.assign(f.state, patch);
    assert.equal((await f.plugin.auth.checkin(f.getAuth)).outcome, outcome);
  }
  assert.equal(f.posts().length, 0);
});

test('AjaxWS requires durable state before submitting a checkin', async t => {
  const f = await fixture(t, { saveFails: true });
  const result = await f.plugin.auth.checkin(f.getAuth);
  assert.equal(result.outcome, 'failed');
  assert.match(result.message, /无法保存/);
  assert.equal(f.posts().length, 0);
});

test('AjaxWS requires a working host account lock before starting checkin requests', async t => {
  const f = await fixture(t);
  for (const lock of [undefined, async () => ({})]) {
    f.input.client.auth.lock = lock;
    const plugin = await f.restart();
    assert.equal((await plugin.auth.checkin(f.getAuth)).outcome, 'failed');
    assert.equal(f.state.requests.length, 0);
  }
});

test('AjaxWS keeps uncertain submissions across plugin restarts without repeating the POST', async t => {
  const f = await fixture(t, { unconfirmed: true });
  const first = await f.plugin.auth.checkin(f.getAuth);
  assert.equal(first.outcome, 'failed');
  assert.equal(first.credit, undefined);
  const restarted = await f.restart();
  assert.equal((await restarted.auth.checkin(f.getAuth)).outcome, 'failed');
  assert.equal(f.posts().length, 1);
});

test('AjaxWS does not follow or repeat checkin redirects', async t => {
  const f = await fixture(t, { redirect: true });
  assert.equal((await f.plugin.auth.checkin(f.getAuth)).outcome, 'failed');
  assert.equal((await f.plugin.auth.checkin(f.getAuth)).outcome, 'failed');
  assert.equal(f.posts().length, 1);
});

test('AjaxWS balance cyber errors persist and stop later usage, checkin and model requests', async t => {
  const f = await fixture(t, { cyberAt: '/api/user/self' });
  assert.equal((await f.plugin.auth.usage(f.getAuth)).err_type, 'cyber_policy');
  const before = f.state.requests.length;
  f.state.cyberAt = undefined;
  const restarted = await f.restart();
  assert.equal((await restarted.auth.usage(f.getAuth)).err_type, 'cyber_policy');
  assert.equal((await restarted.auth.checkin(f.getAuth)).err_type, 'cyber_policy');
  await assert.rejects(restarted.provider.models({}, { auth: await f.getAuth() }), /cyber_policy/);
  const loader = await restarted.auth.loader(f.getAuth);
  const stopped = await (await loader.fetch(`${f.origin}/v1/responses`, { method: 'POST' })).json();
  assert.equal(stopped.error.err_type, 'cyber_policy');
  assert.doesNotMatch(stopped.error.message, /重试|retry/i);
  assert.equal(f.state.requests.length, before);
});

test('AjaxWS model catalog cyber errors persist without making a fallback request', async t => {
  const f = await fixture(t, { cyberAt: '/v1/models' });
  await assert.rejects(f.plugin.provider.models({}, { auth: await f.getAuth() }), /cyber_policy/);
  assert.equal(f.state.auth.metadata.ajaxwsCyberStopped, true);
  assert.deepEqual(f.state.requests.map(request => request.path), ['/v1/models']);
});

test('AjaxWS POST cyber errors stop without attempting a confirmation request', async t => {
  const f = await fixture(t, { postCyber: true });
  const result = await f.plugin.auth.checkin(f.getAuth);
  assert.equal(result.err_type, 'cyber_policy');
  assert.doesNotMatch(result.message, /重试|retry/i);
  assert.equal(f.state.requests.at(-1).method, 'POST');
  const before = f.state.requests.length;
  const restarted = await f.restart();
  assert.equal((await restarted.auth.checkin(f.getAuth)).err_type, 'cyber_policy');
  assert.equal(f.state.requests.length, before);
});

test('AjaxWS reports when a cyber stop cannot be saved and keeps blocking in this session', async t => {
  const f = await fixture(t, { saveFails: true, cyberAt: '/api/user/self' });
  assert.match((await f.plugin.auth.usage(f.getAuth)).error, /停止状态未能保存/);
  const before = f.state.requests.length;
  await f.plugin.auth.usage(f.getAuth);
  await f.plugin.auth.checkin(f.getAuth);
  assert.equal(f.state.requests.length, before);
});

test('AjaxWS model requests keep credentials on model paths and persist terminal cyber errors', async t => {
  const f = await fixture(t);
  const loader = await f.plugin.auth.loader(f.getAuth);
  await assert.rejects(loader.fetch('https://example.invalid/v1/responses'), /同源/);
  await assert.rejects(loader.fetch(`${f.origin}/api/user/self`), /同源/);
  assert.equal(f.state.requests.length, 0);
  await loader.fetch(`${f.origin}/v1/responses`, { method: 'POST' });
  assert.equal(f.state.requests.at(-1).authorization, `Bearer ${MODEL_KEY}`);
  f.state.cyberAt = '/v1/responses';
  const stopped = await (await loader.fetch(`${f.origin}/v1/responses`, { method: 'POST' })).json();
  assert.equal(stopped.error.type, 'cyber_policy');
  assert.doesNotMatch(stopped.error.message, /重试|retry/i);
  const before = f.state.requests.length;
  const restarted = await f.restart();
  const nextLoader = await restarted.auth.loader(f.getAuth);
  await nextLoader.fetch(`${f.origin}/v1/responses`, { method: 'POST' });
  assert.equal(f.state.requests.length, before);
});
