import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as plugins from '../index.mjs';
import { createJarvisAIPlugin } from '../jarvisai.mjs';

const API_KEY = `fixture-jarvisai-${'k'.repeat(32)}`;
const API_BASE = 'https://jarvisai.to/v1';
const ACCESS_TOKEN = 'fixture-access-token';
const REFRESH_TOKEN = 'fixture-refresh-token';

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function fixture(options = {}) {
  const state = {
    requests: [],
    profile: { id: 77, username: 'fixture-user', balance: 123.45 },
    perkStatus: {
      user: { id: 77, banned: false },
      checkin: { done: false, amount: 340, streak: 2, today: '20261213' },
    },
    checkinPost: { amount: 340, streak: 3 },
    ...options,
  };
  const fetchImpl = async (target, init = {}) => {
    const request = target instanceof Request ? target : new Request(target, init);
    const url = new URL(request.url);
    const body = await request.clone().text();
    state.requests.push({
      method: request.method,
      url: request.url,
      path: url.pathname,
      headers: Object.fromEntries(request.headers.entries()),
      body,
      redirect: init.redirect ?? request.redirect,
    });
    if (state.modelStatus && url.pathname === '/v1/models') {
      return json({ error: { message: 'fixture model access denied' } }, state.modelStatus);
    }
    if (url.pathname === '/v1/models') {
      return json({ data: [
        { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol' },
        { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' },
        { id: 'gpt-6-astra', name: 'GPT-6 Astra' },
      ] });
    }
    if (url.pathname === '/v1/responses') {
      return new Response('event: response.output_text.delta\ndata: {"delta":"fixture-ok"}\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    if (url.pathname === '/api/v1/user/profile') {
      if (state.profileStatus) {
        return json({ code: state.profileStatus, message: 'temporary profile failure' }, state.profileStatus);
      }
      if (request.headers.get('authorization') !== `Bearer ${state.expectedAccess ?? ACCESS_TOKEN}`) {
        return json({ code: 401, message: 'unauthorized' }, 401);
      }
      return json({ code: 0, data: state.profile });
    }
    if (url.pathname === '/api/v1/auth/refresh') {
      state.refreshRequests = (state.refreshRequests ?? 0) + 1;
      const posted = JSON.parse(body || '{}');
      state.refreshTokenUsed = posted.refresh_token;
      return json({ code: 0, data: {
        access_token: 'rotated-access-token',
        refresh_token: 'rotated-refresh-token',
        expires_in: 900,
      } });
    }
    if (url.pathname === '/perks/api/status') {
      if (request.headers.get('authorization') !== `Bearer ${state.expectedAccess ?? ACCESS_TOKEN}`) {
        return json({ error: '请先登录' }, 401);
      }
      return json(state.perkStatus);
    }
    if (url.pathname === '/perks/api/checkin' && request.method === 'POST') {
      state.checkinPosts = (state.checkinPosts ?? 0) + 1;
      if (state.checkinFailure) return json({ error: state.checkinFailure }, 500);
      state.perkStatus.checkin.done = true;
      if (state.todayAfterCheckin) state.perkStatus.checkin.today = state.todayAfterCheckin;
      return json(state.checkinPost);
    }
    return json({ error: 'unexpected fixture endpoint' }, 404);
  };
  return { state, fetchImpl };
}

test('JarvisAI is an independently exported Magpie provider', async () => {
  assert.equal(typeof plugins.JarvisAIPlugin, 'function');
  const plugin = await plugins.JarvisAIPlugin({ directory: process.cwd() }, {});
  assert.equal(plugin.provider.id, 'jarvisai');
  assert.equal(plugin.auth.provider, 'jarvisai');
  assert.deepEqual(plugin.auth.methods.map(method => method.id), ['key', 'web']);
  assert.equal(typeof plugin.auth.usage, 'function');
  assert.equal(typeof plugin.auth.checkin, 'function');
});

test('JarvisAI API Key login verifies the live model catalog and lists available models', async () => {
  const f = fixture();
  const plugin = await createJarvisAIPlugin({}, {}, { fetchImpl: f.fetchImpl });
  const method = plugin.auth.methods[0];
  const account = await method.authorize({ apiKey: API_KEY });

  assert.equal(account.type, 'success');
  assert.equal(account.key, API_KEY);
  assert.deepEqual(f.state.requests.map(request => request.path), ['/v1/models']);
  assert.equal(f.state.requests[0].headers.authorization, `Bearer ${API_KEY}`);
  assert.match(f.state.requests[0].headers['user-agent'], /^codex_cli_rs\//);
  assert.equal(f.state.requests[0].headers.originator, 'codex_cli_rs');
  assert.match(f.state.requests[0].headers['x-codex-window-id'], /^[0-9a-f-]{36}$/i);
  assert.equal(f.state.requests[0].headers['x-codex-window-id'], f.state.requests[0].headers['session-id']);
  assert.equal(f.state.requests[0].redirect, 'error');

  const models = await plugin.provider.models({}, { auth: { type: 'api', key: API_KEY } });
  assert.deepEqual(Object.keys(models), ['gpt-6.1-sol', 'gpt-6.3-astra', 'gpt-6-astra']);
  assert.equal(models['gpt-6.1-sol'].api.url, API_BASE);
  assert.equal(models['gpt-6.1-sol'].api.npm, '@ai-sdk/openai');
  assert.equal(models['gpt-6.1-sol'].limit.context, 270000);
  const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
  assert.deepEqual(Object.keys(models['gpt-6.1-sol'].variants), efforts);
  assert.deepEqual(Object.keys(models['gpt-6-astra'].variants), efforts);
  assert.deepEqual(Object.keys(models['gpt-6.3-astra'].variants), [...efforts, 'persistent']);
});

test('JarvisAI model access rejects an invalid key without exposing it in the error', async () => {
  const f = fixture({ modelStatus: 401 });
  const plugin = await createJarvisAIPlugin({}, {}, { fetchImpl: f.fetchImpl });
  const result = await plugin.auth.methods[0].authorize({ apiKey: API_KEY });

  assert.equal(result.type, 'failed');
  assert.doesNotMatch(result.error, new RegExp(API_KEY));
});

test('JarvisAI sends streaming Responses requests with the configured Codex identity', async () => {
  const f = fixture();
  const plugin = await createJarvisAIPlugin({}, { userAgent: 'opencode' }, { fetchImpl: f.fetchImpl });
  const loader = await plugin.auth.loader(async () => ({ type: 'api', key: API_KEY }));
  const response = await loader.fetch(`${API_BASE}/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-key', 'x-api-key': 'wrong-key' },
    body: JSON.stringify({ model: 'gpt-6.1-sol', input: 'fixture prompt', stream: true }),
  });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  assert.match(await response.text(), /fixture-ok/);
  const request = f.state.requests.at(-1);
  assert.equal(request.path, '/v1/responses');
  assert.equal(request.headers.authorization, `Bearer ${API_KEY}`);
  assert.equal(request.headers['x-api-key'], undefined);
  assert.equal(request.headers['user-agent'], 'opencode/1.19.6');
  assert.equal(request.headers.originator, 'codex_cli_rs');
  assert.match(request.headers['x-codex-window-id'], /^[0-9a-f-]{36}$/i);
  assert.equal(request.headers['x-codex-window-id'], request.headers['session-id']);
  assert.equal(request.redirect, 'error');

  const switched = await loader.fetch(`${API_BASE}/responses`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'user-agent': 'codex_cli_rs/0.175.0 (Windows 10.0.19045; x86_64) WindowsTerminal',
      originator: 'codex_cli_rs',
      'x-codex-window-id': '00000000-0000-4000-8000-000000000002',
      'session-id': '00000000-0000-4000-8000-000000000002',
    },
    body: JSON.stringify({ model: 'gpt-6.1-sol', input: 'fixture prompt', stream: true }),
  });
  assert.equal(switched.status, 200);
  const switchedRequest = f.state.requests.at(-1);
  assert.equal(switchedRequest.headers['user-agent'], 'codex_cli_rs/0.175.0 (Windows 10.0.19045; x86_64) WindowsTerminal');
  assert.equal(switchedRequest.headers['x-codex-window-id'], '00000000-0000-4000-8000-000000000002');
});

test('JarvisAI rejects non-streaming and off-origin model requests before forwarding credentials', async () => {
  const f = fixture();
  const plugin = await createJarvisAIPlugin({}, {}, { fetchImpl: f.fetchImpl });
  const loader = await plugin.auth.loader(async () => ({ type: 'api', key: API_KEY }));
  const nonStreaming = await loader.fetch(`${API_BASE}/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-6.1-sol', input: 'fixture prompt', stream: false }),
  });

  assert.equal(nonStreaming.status, 400);
  assert.equal(f.state.requests.length, 0);
  await assert.rejects(loader.fetch('https://other.example/v1/responses', {
    method: 'POST', body: JSON.stringify({ stream: true }),
  }), /JarvisAI/);
  await assert.rejects(loader.fetch(`${API_BASE}/chat/completions`, {
    method: 'POST', body: JSON.stringify({ stream: true }),
  }), /Responses API/);
  assert.equal(f.state.requests.length, 0);
});

test('JarvisAI website login pairs the model key with the browser session', async () => {
  const f = fixture();
  const browserState = { closed: false, url: '', targetPrefix: '', captureOptions: null };
  const browserLogin = async (url, options) => {
    browserState.url = url;
    browserState.targetPrefix = options.targetPrefix;
    return {
      port: 9222,
      async close() { browserState.closed = true; },
    };
  };
  const captureLogin = async (session, options) => {
    assert.equal(session.port, 9222);
    browserState.captureOptions = options;
    return {
      accessToken: ACCESS_TOKEN,
      refreshToken: REFRESH_TOKEN,
      expiresAt: Date.now() + 15 * 60 * 1000,
      email: 'fixture@example.invalid',
    };
  };
  const plugin = await createJarvisAIPlugin({}, {}, { fetchImpl: f.fetchImpl, browserLogin, captureLogin });
  const method = plugin.auth.methods.find(item => item.id === 'web');
  assert.ok(method);

  const login = await method.authorize({ apiKey: API_KEY });
  assert.equal(login.method, 'auto');
  assert.equal(login.opened, true);
  assert.equal(browserState.url, 'https://jarvisai.to/login');
  assert.equal(browserState.targetPrefix, 'https://jarvisai.to/');
  assert.equal(browserState.captureOptions.origin, 'https://jarvisai.to');
  assert.equal(browserState.captureOptions.timeoutMs, 5 * 60 * 1000);
  const account = await login.callback();

  assert.equal(account.type, 'success');
  assert.equal(account.access, ACCESS_TOKEN);
  assert.equal(account.refresh, REFRESH_TOKEN);
  assert.equal(account.metadata.modelKey, API_KEY);
  assert.equal(account.metadata.externalId, '77');
  assert.equal(account.accountId, '77');
  assert.equal(browserState.closed, true);
  assert.deepEqual(f.state.requests.map(request => request.path), ['/v1/models', '/api/v1/user/profile']);
  assert.equal(f.state.requests[1].headers.authorization, `Bearer ${ACCESS_TOKEN}`);
});

test('JarvisAI reports a confirmed capped check-in without inventing a credit amount', async () => {
  const f = fixture({ checkinPost: { capped: true, cap: 5000, streak: 3 } });
  let auth = {
    type: 'oauth', access: ACCESS_TOKEN, refresh: REFRESH_TOKEN,
    expires: Date.now() + 10 * 60 * 1000,
    metadata: { modelKey: API_KEY, externalId: '77' },
  };
  const authClient = {
    async lock(_path, work) { return work(auth); },
    async set({ body }) { auth = structuredClone(body); },
  };
  const plugin = await createJarvisAIPlugin({ client: { auth: authClient } }, {}, { fetchImpl: f.fetchImpl });
  const result = await plugin.auth.checkin(async () => auth);

  assert.equal(result.outcome, 'done');
  assert.equal(Object.hasOwn(result, 'credit'), false);
  assert.match(result.message, /5000\.00 USD 上限/);
  assert.equal(f.state.checkinPosts, 1);
  assert.equal(auth.metadata.lastCheckinDate, '20261213');
  assert.equal(auth.metadata.pendingCheckinDate, null);
});

test('JarvisAI OAuth accounts load models and call Responses with the paired model key', async () => {
  const f = fixture();
  const auth = {
    type: 'oauth', access: ACCESS_TOKEN, refresh: REFRESH_TOKEN,
    expires: Date.now() + 10 * 60 * 1000,
    metadata: { modelKey: API_KEY, externalId: '77' },
  };
  const plugin = await createJarvisAIPlugin({}, {}, { fetchImpl: f.fetchImpl });
  const models = await plugin.provider.models({}, { auth });
  const loader = await plugin.auth.loader(async () => auth);
  const response = await loader.fetch(`${API_BASE}/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-6.1-sol', input: 'fixture prompt', stream: true }),
  });

  assert.deepEqual(Object.keys(models), ['gpt-6.1-sol', 'gpt-6.3-astra', 'gpt-6-astra']);
  assert.equal(response.status, 200);
  assert.equal(f.state.requests.at(-1).headers.authorization, `Bearer ${API_KEY}`);
});

test('JarvisAI API-key-only accounts cannot query website balance or sign in', async () => {
  const f = fixture();
  const plugin = await createJarvisAIPlugin({}, {}, { fetchImpl: f.fetchImpl });
  const result = await plugin.auth.usage(async () => ({ type: 'api', key: API_KEY }));
  const checkin = await plugin.auth.checkin(async () => ({ type: 'api', key: API_KEY }));

  assert.equal(result.windows[0].name, '账户余额');
  assert.match(result.windows[0].display, /网页登录/);
  assert.equal(checkin.outcome, 'inactive');
  assert.match(checkin.message, /网页登录/);
  assert.equal(f.state.requests.length, 0);
});

test('JarvisAI balance reads the dashboard profile only and never checks in', async () => {
  const f = fixture();
  const plugin = await createJarvisAIPlugin({}, {}, { fetchImpl: f.fetchImpl });
  const auth = {
    type: 'oauth', access: ACCESS_TOKEN, refresh: REFRESH_TOKEN,
    expires: Date.now() + 10 * 60 * 1000,
    metadata: { modelKey: API_KEY, externalId: '77' },
  };
  const result = await plugin.auth.usage(async () => auth);

  assert.equal(result.balance, '123.45 USD');
  assert.equal(result.user, 'fixture-user');
  assert.deepEqual(result.windows, [{ name: '账户余额', balance: 123.45, unit: 'USD' }]);
  assert.deepEqual(f.state.requests.map(request => request.path), ['/api/v1/user/profile']);
  assert.equal(f.state.requests[0].method, 'GET');
  assert.match(f.state.requests[0].headers['user-agent'], /^codex_cli_rs\//);
  assert.equal(f.state.requests[0].headers.originator, 'codex_cli_rs');
  assert.match(f.state.requests[0].headers['x-codex-window-id'], /^[0-9a-f-]{36}$/i);
  assert.equal(f.state.requests[0].headers['x-codex-window-id'], f.state.requests[0].headers['session-id']);
});

test('JarvisAI already-completed daily check-in does not submit again', async () => {
  const f = fixture({
    perkStatus: {
      user: { id: 77, banned: false },
      checkin: { done: true, amount: 340, streak: 3, today: '20261213' },
    },
  });
  const auth = {
    type: 'oauth', access: ACCESS_TOKEN, refresh: REFRESH_TOKEN,
    expires: Date.now() + 10 * 60 * 1000,
    metadata: { modelKey: API_KEY, externalId: '77' },
  };
  const authClient = {
    async lock(_path, work) { return work(auth); },
    async set() { assert.fail('a completed check-in must not update or submit'); },
  };
  const plugin = await createJarvisAIPlugin({ client: { auth: authClient } }, {}, { fetchImpl: f.fetchImpl });
  const result = await plugin.auth.checkin(async () => auth);

  assert.equal(result.outcome, 'done');
  assert.equal(f.state.checkinPosts ?? 0, 0);
  assert.deepEqual(f.state.requests.map(request => request.path), ['/api/v1/user/profile', '/perks/api/status']);
});

test('JarvisAI submits one daily check-in and confirms it with status', async () => {
  const f = fixture();
  const saved = [];
  const authClient = {
    async lock(_path, work) { return work(auth); },
    async set({ body }) { auth = structuredClone(body); saved.push(auth); },
  };
  let auth = {
    type: 'oauth', access: ACCESS_TOKEN, refresh: REFRESH_TOKEN,
    expires: Date.now() + 10 * 60 * 1000,
    metadata: { modelKey: API_KEY, externalId: '77' },
  };
  const plugin = await createJarvisAIPlugin({ client: { auth: authClient } }, {}, { fetchImpl: f.fetchImpl });
  const result = await plugin.auth.checkin(async () => auth);

  assert.equal(result.outcome, 'claimed');
  assert.equal(result.credit, 340);
  assert.equal(f.state.checkinPosts, 1);
  assert.deepEqual(f.state.requests.map(request => `${request.method} ${request.path}`), [
    'GET /api/v1/user/profile', 'GET /perks/api/status', 'POST /perks/api/checkin', 'GET /perks/api/status',
  ]);
  assert.equal(f.state.requests[1].headers.authorization, `Bearer ${ACCESS_TOKEN}`);
  assert.equal(f.state.requests[1].headers.originator, 'codex_cli_rs');
  assert.equal(saved[0].metadata.pendingCheckinDate, '20261213');
  assert.equal(saved.at(-1).metadata.lastCheckinDate, '20261213');
  assert.equal(saved.at(-1).metadata.pendingCheckinDate, null);
});

test('JarvisAI an unconfirmed check-in is never automatically repeated', async () => {
  const f = fixture({ checkinFailure: 'temporary failure' });
  let auth = {
    type: 'oauth', access: ACCESS_TOKEN, refresh: REFRESH_TOKEN,
    expires: Date.now() + 10 * 60 * 1000,
    metadata: { modelKey: API_KEY, externalId: '77' },
  };
  const authClient = {
    async lock(_path, work) { return work(auth); },
    async set({ body }) { auth = structuredClone(body); },
  };
  const plugin = await createJarvisAIPlugin({ client: { auth: authClient } }, {}, { fetchImpl: f.fetchImpl });
  const first = await plugin.auth.checkin(async () => auth);

  assert.equal(first.outcome, 'failed');
  assert.match(first.message, /HTTP 500/);
  assert.equal(f.state.checkinPosts, 1);
  assert.equal(auth.metadata.pendingCheckinDate, '20261213');
  const second = await plugin.auth.checkin(async () => auth);
  assert.equal(second.outcome, 'failed');
  assert.match(second.message, /不会再次提交/);
  assert.equal(f.state.checkinPosts, 1);
});

test('JarvisAI will not claim when the perks account id differs from the saved account', async () => {
  const f = fixture({ perkStatus: {
    user: { id: 88, banned: false },
    checkin: { done: false, amount: 340, streak: 2, today: '20261213' },
  } });
  const auth = {
    type: 'oauth', access: ACCESS_TOKEN, refresh: REFRESH_TOKEN,
    expires: Date.now() + 10 * 60 * 1000,
    accountId: '77', metadata: { modelKey: API_KEY, externalId: '77' },
  };
  const authClient = {
    async lock(_path, work) { return work(auth); },
    async set() { assert.fail('a mismatched account must not be saved or checked in'); },
  };
  const plugin = await createJarvisAIPlugin({ client: { auth: authClient } }, {}, { fetchImpl: f.fetchImpl });
  await assert.rejects(plugin.auth.checkin(async () => auth), /另一个账号/);
  assert.equal(f.state.checkinPosts ?? 0, 0);
  assert.deepEqual(f.state.requests.map(request => request.path), ['/api/v1/user/profile', '/perks/api/status']);
});

test('JarvisAI reports an unconfirmed pending check-in as failed and never posts again', async () => {
  const f = fixture();
  const auth = {
    type: 'oauth', access: ACCESS_TOKEN, refresh: REFRESH_TOKEN,
    expires: Date.now() + 10 * 60 * 1000,
    metadata: { modelKey: API_KEY, externalId: '77', pendingCheckinDate: '20261213' },
  };
  const authClient = {
    async lock(_path, work) { return work(auth); },
    async set() { assert.fail('an unconfirmed prior submission must remain pending'); },
  };
  const plugin = await createJarvisAIPlugin({ client: { auth: authClient } }, {}, { fetchImpl: f.fetchImpl });
  const result = await plugin.auth.checkin(async () => auth);

  assert.equal(result.outcome, 'failed');
  assert.match(result.message, /不会再次提交/);
  assert.equal(f.state.checkinPosts ?? 0, 0);
});

test('JarvisAI last confirmed check-in date prevents a duplicate submission', async () => {
  const f = fixture();
  const auth = {
    type: 'oauth', access: ACCESS_TOKEN, refresh: REFRESH_TOKEN,
    expires: Date.now() + 10 * 60 * 1000,
    metadata: { modelKey: API_KEY, externalId: '77', lastCheckinDate: '20261213' },
  };
  const authClient = {
    async lock(_path, work) { return work(auth); },
    async set() { assert.fail('an already-recorded check-in must not update the account'); },
  };
  const plugin = await createJarvisAIPlugin({ client: { auth: authClient } }, {}, { fetchImpl: f.fetchImpl });
  const result = await plugin.auth.checkin(async () => auth);

  assert.equal(result.outcome, 'done');
  assert.match(result.message, /不会再次提交/);
  assert.equal(f.state.checkinPosts ?? 0, 0);
});

test('JarvisAI does not confirm a check-in across a site-day boundary', async () => {
  const f = fixture({ todayAfterCheckin: '20261214' });
  let auth = {
    type: 'oauth', access: ACCESS_TOKEN, refresh: REFRESH_TOKEN,
    expires: Date.now() + 10 * 60 * 1000,
    metadata: { modelKey: API_KEY, externalId: '77' },
  };
  const authClient = {
    async lock(_path, work) { return work(auth); },
    async set({ body }) { auth = structuredClone(body); },
  };
  const plugin = await createJarvisAIPlugin({ client: { auth: authClient } }, {}, { fetchImpl: f.fetchImpl });
  const result = await plugin.auth.checkin(async () => auth);

  assert.equal(result.outcome, 'failed');
  assert.equal(auth.metadata.pendingCheckinDate, '20261213');
  assert.equal(auth.metadata.lastCheckinDate, undefined);
  assert.equal(f.state.checkinPosts, 1);
});

test('JarvisAI auth.refresh leaves persistence to the host renewal lock', async () => {
  const f = fixture({ expectedAccess: 'rotated-access-token' });
  const auth = {
    type: 'oauth', access: ACCESS_TOKEN, refresh: REFRESH_TOKEN,
    expires: Date.now() - 1000,
    accountId: '77', metadata: { modelKey: API_KEY, externalId: '77' },
  };
  const authClient = {
    async lock() { assert.fail('the Magpie host already owns the refresh lock'); },
    async set() { assert.fail('the host saves auth.refresh output'); },
  };
  const plugin = await createJarvisAIPlugin({ client: { auth: authClient } }, {}, { fetchImpl: f.fetchImpl });
  const renewed = await plugin.auth.refresh(auth);

  assert.equal(renewed.access, 'rotated-access-token');
  assert.equal(renewed.refresh, 'rotated-refresh-token');
  assert.ok(renewed.expires > Date.now());
  assert.equal(renewed.accountId, '77');
  assert.equal(renewed.metadata.externalId, '77');
  assert.equal(renewed.metadata.identityLabel, 'fixture-user');
  assert.equal(renewed.metadata.modelKey, auth.metadata.modelKey);
  assert.deepEqual(f.state.requests.map(request => request.path), [
    '/api/v1/auth/refresh', '/api/v1/user/profile',
  ]);
});

test('JarvisAI auth.refresh refuses a rotated session for another account', async () => {
  const f = fixture({
    expectedAccess: 'rotated-access-token',
    profile: { id: 88, username: 'other-user', balance: 999 },
  });
  const auth = {
    type: 'oauth', access: ACCESS_TOKEN, refresh: REFRESH_TOKEN,
    expires: Date.now() - 1000,
    accountId: '77', metadata: { externalId: '77' },
  };
  const plugin = await createJarvisAIPlugin({}, {}, { fetchImpl: f.fetchImpl });

  await assert.rejects(plugin.auth.refresh(auth), /另一个账号/);
  assert.deepEqual(f.state.requests.map(request => request.path), [
    '/api/v1/auth/refresh', '/api/v1/user/profile',
  ]);
});

test('JarvisAI auth.refresh returns rotated credentials if profile verification temporarily fails', async () => {
  const f = fixture({ profileStatus: 503 });
  const auth = {
    type: 'oauth', access: ACCESS_TOKEN, refresh: REFRESH_TOKEN,
    expires: Date.now() - 1000,
    accountId: '77', metadata: { modelKey: API_KEY, externalId: '77' },
  };
  const plugin = await createJarvisAIPlugin({}, {}, { fetchImpl: f.fetchImpl });

  const renewed = await plugin.auth.refresh(auth);

  assert.equal(renewed.access, 'rotated-access-token');
  assert.equal(renewed.refresh, 'rotated-refresh-token');
  assert.deepEqual(f.state.requests.map(request => request.path), [
    '/api/v1/auth/refresh', '/api/v1/user/profile',
  ]);
});

test('JarvisAI never persists an expired session rotated to another account', async () => {
  const f = fixture({
    expectedAccess: 'rotated-access-token',
    profile: { id: 88, username: 'other-user', balance: 999 },
  });
  const auth = {
    type: 'oauth', access: ACCESS_TOKEN, refresh: REFRESH_TOKEN,
    expires: Date.now() - 1000,
    accountId: '77', metadata: { modelKey: API_KEY, externalId: '77' },
  };
  const authClient = {
    async lock(_path, work) { return work(auth); },
    async set() { assert.fail('a rotated session for another account must not be saved'); },
  };
  const plugin = await createJarvisAIPlugin({ client: { auth: authClient } }, {}, { fetchImpl: f.fetchImpl });
  const result = await plugin.auth.usage(async () => auth);

  assert.match(result.error, /另一个账号/);
  assert.deepEqual(f.state.requests.map(request => request.path), [
    '/api/v1/auth/refresh', '/api/v1/user/profile',
  ]);
});

test('JarvisAI stops if the locked account was removed before a balance read', async () => {
  const f = fixture();
  const auth = {
    type: 'oauth', access: ACCESS_TOKEN, refresh: REFRESH_TOKEN,
    expires: Date.now() + 10 * 60 * 1000,
    metadata: { externalId: '77' },
  };
  const authClient = {
    async lock(_path, work) { return work(undefined); },
    async set() { assert.fail('a removed account must not be recreated'); },
  };
  const plugin = await createJarvisAIPlugin({ client: { auth: authClient } }, {}, { fetchImpl: f.fetchImpl });
  const result = await plugin.auth.usage(async () => auth);

  assert.match(result.error, /会话不存在/);
  assert.equal(f.state.requests.length, 0);
});

test('JarvisAI expired dashboard sessions rotate and persist before balance reads', async () => {
  const f = fixture({ expectedAccess: 'rotated-access-token' });
  const saved = [];
  let auth = {
    type: 'oauth', access: ACCESS_TOKEN, refresh: REFRESH_TOKEN,
    expires: Date.now() - 1000,
    metadata: { modelKey: API_KEY, externalId: '77' },
  };
  const authClient = {
    async lock(_path, work) { return work(auth); },
    async set({ body }) { auth = structuredClone(body); saved.push(auth); },
  };
  const plugin = await createJarvisAIPlugin({ client: { auth: authClient } }, {}, { fetchImpl: f.fetchImpl });
  const result = await plugin.auth.usage(async () => auth);

  assert.equal(result.balance, '123.45 USD');
  assert.equal(f.state.refreshRequests, 1);
  assert.equal(f.state.refreshTokenUsed, REFRESH_TOKEN);
  assert.equal(auth.access, 'rotated-access-token');
  assert.equal(auth.refresh, 'rotated-refresh-token');
  assert.ok(saved.length >= 1);
  assert.equal(auth.metadata.identityLabel, 'fixture-user');
  assert.deepEqual(f.state.requests.map(request => request.path), [
    '/api/v1/auth/refresh', '/api/v1/user/profile',
  ]);
});

test('JarvisAI does not use or expire an account replaced before the lock is acquired', async () => {
  const f = fixture();
  const initial = {
    type: 'oauth', access: ACCESS_TOKEN, refresh: REFRESH_TOKEN,
    expires: Date.now() + 10 * 60 * 1000,
    metadata: { externalId: '77' },
  };
  const replacement = { type: 'api', key: API_KEY };
  const authClient = {
    async lock(_path, work) { return work(replacement); },
    async set() { assert.fail('a replaced account must not be saved or marked expired'); },
  };
  const plugin = await createJarvisAIPlugin({ client: { auth: authClient } }, {}, { fetchImpl: f.fetchImpl });

  const balance = await plugin.auth.usage(async () => initial);
  const checkin = await plugin.auth.checkin(async () => initial);

  assert.match(balance.error, /账号在操作期间发生变化/);
  assert.equal(balance.signIn, undefined);
  assert.equal(checkin.outcome, 'failed');
  assert.match(checkin.message, /账号在操作期间发生变化/);
  assert.equal(checkin.signIn, undefined);
  assert.equal(f.state.requests.length, 0);
});

test('JarvisAI saves rotated credentials when a temporary profile read fails', async () => {
  const f = fixture({ profileStatus: 503 });
  const saved = [];
  let auth = {
    type: 'oauth', access: ACCESS_TOKEN, refresh: REFRESH_TOKEN,
    expires: Date.now() - 1000,
    metadata: { modelKey: API_KEY, externalId: '77' },
  };
  const authClient = {
    async lock(_path, work) { return work(auth); },
    async set({ body }) { auth = structuredClone(body); saved.push(auth); },
  };
  const plugin = await createJarvisAIPlugin({ client: { auth: authClient } }, {}, { fetchImpl: f.fetchImpl });

  const result = await plugin.auth.usage(async () => auth);

  assert.match(result.error, /HTTP 503/);
  assert.deepEqual(result.windows, []);
  assert.equal(result.balance, undefined);
  assert.equal(f.state.refreshRequests, 1);
  assert.equal(f.state.refreshTokenUsed, REFRESH_TOKEN);
  assert.equal(f.state.requests.filter(request => request.path === '/perks/api/checkin').length, 0);
  assert.equal(saved.length, 1);
  assert.equal(auth.access, 'rotated-access-token');
  assert.equal(auth.refresh, 'rotated-refresh-token');
  assert.equal(auth.metadata.modelKey, API_KEY);
});
