import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';

const directory = process.env.MAGPIE_PLUGIN_UNDER_TEST ?? fileURLToPath(new URL('../', import.meta.url));
const plugins = await import(pathToFileURL(join(directory, 'index.mjs')).href);

const TOKEN = 'freegg-readonly-' + 's'.repeat(24);
const API_KEY = 'sk-freegg-model-' + 'k'.repeat(24);

function reply(response, value, status = 200) {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(value));
}

const REFRESH_COOKIE = 'freegg-refresh-' + 'r'.repeat(24);
const NEXT_REFRESH_COOKIE = 'freegg-refresh-' + 'n'.repeat(24);
const ACCESS_TOKEN = 'freegg-access-' + 'a'.repeat(24);
const SESSION_ID = '00000000-0000-4000-8000-000000000001';

function freeggBundle(state) {
  return {
    access_token: ACCESS_TOKEN,
    token_type: 'Bearer',
    access_expires_at: state.accessExpiresAt ?? Math.floor(Date.now() / 1000) + 900,
    session: {
      sid: SESSION_ID,
      current: true,
      login_method: 'oauth:github',
      ip: '127.0.0.1',
      user_agent: 'magpie-test',
      created_at: Math.floor(Date.now() / 1000) - 60,
      last_active_at: Math.floor(Date.now() / 1000),
      expires_at: Math.floor(Date.now() / 1000) + 30 * 24 * 3600,
    },
    user: { id: 51, username: 'freegg-fixture', role: 1, quota: state.quota },
  };
}

async function fixture(t, initial = {}) {
  const state = {
    requests: [],
    quota: 3750000,
    quotaAfterAllowance: 3750000 + 250000,
    allowance: false,
    checkinEnabled: false,
    checkedInToday: undefined,
    checkinStatusFails: false,
    statusEndpointFails: false,
    selfMalformed: false,
    accountId: 51,
    refreshAccepted: true,
    refreshAcceptedOnce: false,
    expiredAccessTokens: [],
    ...initial,
  };
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const path = new URL(request.url, 'http://localhost').pathname;
    const body = chunks.length ? Buffer.concat(chunks).toString() : undefined;
    if (path !== '/api/user/auth/refresh') {
      state.requests.push({ method: request.method, path, userAgent: request.headers['user-agent'],
        originator: request.headers.originator, windowId: request.headers['x-codex-window-id'],
        sessionId: request.headers['session-id'],
        authorization: request.headers.authorization, body });
    }
    if (state.statusCode) return reply(response, { success: false }, state.statusCode);
    if (state.malformed) return reply(response, { success: true, data: { quota: 'unknown' } });
    if (state.redirect) {
      response.writeHead(302, { location: state.redirect });
      return response.end();
    }
    if (path === '/api/user/self') {
      if (state.expiredAccessTokens.includes(request.headers.authorization?.slice(7))) {
        return reply(response, { success: false, code: 'AUTH_TOKEN_EXPIRED' }, 401);
      }
      if (state.selfStatusCode) return reply(response, { success: false }, state.selfStatusCode);
      if (state.selfMalformed) return reply(response, { success: true, data: {} });
      return reply(response, {
        success: true,
        data: { id: state.accountId, username: 'freegg-fixture', quota: state.allowance ? state.quotaAfterAllowance : state.quota },
      });
    }
    if (path === '/api/user/auth/refresh') {
      state.refreshUserAgents = state.refreshUserAgents ?? [];
      state.refreshUserAgents.push(request.headers['user-agent']);
      state.refreshFingerprints = state.refreshFingerprints ?? [];
      state.refreshFingerprints.push({ originator: request.headers.originator,
        windowId: request.headers['x-codex-window-id'], sessionId: request.headers['session-id'] });
      if (state.refreshStatusCode) {
        const errorResponse = { success: false, ...(state.refreshErrorCode ? { code: state.refreshErrorCode } : {}) };
        return reply(response, errorResponse, state.refreshStatusCode);
      }
      if (!state.refreshAccepted || (state.refreshAcceptedOnce && state.refreshCalls > 0)) {
        return reply(response, { success: false, code: 'AUTH_SESSION_MISMATCH', message: 'Conflict' }, 409);
      }
      state.refreshCalls = (state.refreshCalls ?? 0) + 1;
      const quota = state.allowance ? state.quotaAfterAllowance : state.quota;
      const bundle = freeggBundle({ ...state, quota });
      state.lastBundle = bundle;
      response.setHeader('set-cookie',
        `new_api_refresh=${NEXT_REFRESH_COOKIE}; Path=/api/user/auth; HttpOnly; SameSite=Strict`);
      return reply(response, { success: true, data: bundle });
    }
    if (path === '/api/status') {
      if (state.statusEndpointFails) return reply(response, { success: false }, 503);
      return reply(response, {
        success: true, data: { checkin_enabled: state.checkinEnabled, quota_per_unit: 250000 },
      });
    }
    if (path === '/api/user/checkin' && request.method === 'GET') {
      state.onCheckinRequest?.();
      if (state.checkinStatusFails) return reply(response, { success: false }, 503);
      return reply(response, {
        success: true,
        data: {
          enabled: state.checkinEnabled,
          stats: state.checkedInToday === undefined ? {} : { checked_in_today: state.checkedInToday },
        },
      });
    }
    if (path === '/api/token/' && request.method === 'GET') {
      const tokens = state.tokens ?? [{
        id: 7, status: 1, key: 'sk-' + 'x'.repeat(40), unlimited_quota: true,
        expired_time: -1, name: 'default',
      }];
      return reply(response, { success: true, data: { items: tokens, total: tokens.length } });
    }
    if (/^\/api\/token\/\d+\/key$/.test(path) && request.method === 'POST') {
      if (state.keyRateLimited) {
        response.setHeader('retry-after', String(state.keyRateLimited));
        return reply(response, { success: false, message: 'rate limited' }, 429);
      }
      const id = Number(path.split('/')[3]);
      const token = (state.tokens ?? []).find(entry => entry.id === id);
      if (!token) return reply(response, { success: false, message: 'not found' }, 404);
      if (state.maskTokenKeys) return reply(response, { success: true, data: token.key });
      return reply(response, { success: true, data: token.fullKey ?? token.key });
    }
    if (path === '/v1/models') return reply(response, {
      data: state.models ?? [{ id: 'gpt-fixture', display_name: 'Fixture Model' }]
    });
    if (path === '/v1/responses') return reply(response, { id: 'fixture-response' });
    return reply(response, { error: `Unexpected fixture request: ${request.method} ${path}` }, 404);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const directory = await mkdtemp(join(tmpdir(), 'magpie-freemodel-'));
  const saved = [];
  const input = { directory, client: { auth: {
    async set({ path, body }) {
      saved.push({ id: path.id, body: structuredClone(body) });
    },
    async lock(_options, work) {
      const latest = state.latestAuth ?? { type: 'api', key: API_KEY, accountId: '51', metadata: {} };
      return work(structuredClone(latest));
    },
  } } };
  const plugin = typeof plugins.FreeggPlugin === 'function'
    ? await plugins.FreeggPlugin(input, {
      sites: { freegg: { apiBaseUrl: origin, panelBaseUrl: origin, baseUrl: `${origin}/v1` } },
    })
    : undefined;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  return { plugin, origin, state, saved };
}

test('FreeGG is an independently exported Magpie provider', async () => {
  assert.equal(typeof plugins.FreeggPlugin, 'function');
  const provider = await plugins.FreeggPlugin({ directory: tmpdir() }, {});
  assert.equal(provider.auth.provider, 'freegg');
  assert.equal(provider.provider.id, 'freegg');
});

test('FreeGG export includes the GitHub login method from the host factory', async () => {
  const provider = await plugins.FreeggPlugin({ directory: tmpdir() }, {});
  const github = provider.auth.methods.find(method => method.id === 'github');
  assert.equal(github?.type, 'oauth');
  assert.match(github?.label ?? '', /GitHub/);
  assert.equal(typeof github?.authorize, 'function');
});

test('FreeGG GitHub authorize forwards the host cancellation signal to browser login', async () => {
  const { createFreeggPlugin } = await import(pathToFileURL(join(directory, 'freegg.mjs')).href);
  const controller = new AbortController();
  const expected = { opened: true, method: 'auto', callback: async () => ({ type: 'success' }) };
  const plugin = await createFreeggPlugin({}, {}, {
    fetchImpl: () => assert.fail('Authorize must not query a panel endpoint'),
    browserLogin: async (_site, { signal }) => {
      assert.equal(signal, controller.signal);
      return expected;
    },
  });
  const github = plugin.auth.methods.find(method => method.id === 'github');
  assert.equal(await github.authorize({}, { signal: controller.signal }), expected);
});

test('FreeGG long-lived token reads only its owner balance and stays separate from model keys', async t => {
  const f = await fixture(t);
  assert.ok(f.plugin, 'FreeGG provider export is required');
  const session = f.plugin.auth.methods.find(method => method.id === 'session');
  const result = await session.authorize({ accessToken: TOKEN });
  assert.equal(result.type, 'success');
  assert.equal(result.metadata.externalId, '51');
  assert.equal(result.metadata.checkinOnly, true);
  assert.equal(result.panelToken, TOKEN);
  const usage = await f.plugin.auth.usage(async () => result);
  assert.equal(usage.balance, '15.00 USD');
  assert.equal(usage.user, 'freegg-fixture');
  assert.equal((await f.plugin.auth.checkin(async () => result)).outcome, 'inactive');
  assert.ok(f.state.requests.filter(request => request.path === '/api/user/self')
    .every(request => request.authorization === `Bearer ${TOKEN}`));
  assert.ok(f.state.requests.filter(request => request.path === '/api/user/self')
    .every(request => String(request.userAgent).startsWith('codex_cli_rs/')));
  assert.ok(f.state.requests.filter(request => request.path === '/api/user/self')
    .every(request => request.originator === 'codex_cli_rs' && request.windowId === request.sessionId &&
      /^[0-9a-f-]{36}$/i.test(request.windowId)));
  assert.ok(f.state.requests.every(request => request.authorization !== `Bearer ${API_KEY}`));
});

test('FreeGG verifies the model API key, lists live models, and blocks cross-origin credential forwarding', async t => {
  const f = await fixture(t);
  assert.ok(f.plugin, 'FreeGG provider export is required');
  const method = f.plugin.auth.methods.find(entry => entry.id === 'key');
  const authorized = await method.authorize({ apiKey: API_KEY });
  assert.equal(authorized.type, 'success');
  assert.equal(authorized.key, API_KEY);
  const models = await f.plugin.provider.models({}, { auth: { type: 'api', key: API_KEY } });
  assert.deepEqual(Object.keys(models), ['gpt-fixture']);
  assert.ok(f.state.requests.filter(request => request.path === '/v1/models')
    .every(request => String(request.userAgent).startsWith('codex_cli_rs/')));
  assert.ok(f.state.requests.filter(request => request.path === '/v1/models')
    .every(request => request.originator === 'codex_cli_rs' && request.windowId === request.sessionId));
  const loader = await f.plugin.auth.loader(async () => ({ type: 'api', key: API_KEY }));
  const response = await loader.fetch(`${f.origin}/v1/responses`, { method: 'POST', body: '{}' });
  assert.equal(response.status, 200);
  assert.equal(f.state.requests.at(-1).authorization, `Bearer ${API_KEY}`);
  await assert.rejects(loader.fetch('https://example.invalid/v1/responses'), /同源/);
  assert.ok(f.state.requests.every(request => request.authorization !== `Bearer ${API_KEY}` || request.path.startsWith('/v1/')));
});

test('FreeGG exposes and forwards persistent for GPT-6.3-Astra', async t => {
  const f = await fixture(t, { models: [{ id: 'gpt-6.3-astra', display_name: 'GPT-6.3 Astra' }] });
  const auth = { type: 'api', key: API_KEY };
  const models = await f.plugin.provider.models({}, { auth });
  const model = models['gpt-6.3-astra'];
  assert.deepEqual(Object.keys(model.variants), ['low', 'medium', 'high', 'xhigh', 'max', 'persistent']);

  const loader = await f.plugin.auth.loader(async () => auth);
  const response = await loader.fetch(`${f.origin}/v1/responses`, {
    method: 'POST',
    body: JSON.stringify({
      model: 'gpt-6.3-astra', input: 'fixture', stream: true,
      reasoning: { effort: 'persistent' }
    })
  });
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(f.state.requests.at(-1).body).reasoning.effort, 'persistent');
});

test('FreeGG oauth loader attaches the discovered model key to model requests', async t => {
  const f = await fixture(t);
  assert.ok(f.plugin, 'FreeGG provider export is required');
  const oauthAuth = {
    type: 'oauth', refresh: REFRESH_COOKIE, expires: Date.now() + 3600_000,
    accountId: '51', metadata: { externalId: '51', modelKey: API_KEY },
  };
  const loader = await f.plugin.auth.loader(async () => oauthAuth);
  const response = await loader.fetch(`${f.origin}/v1/responses`, { method: 'POST', body: '{}' });
  assert.equal(response.status, 200);
  assert.equal(f.state.requests.at(-1).authorization, `Bearer ${API_KEY}`);
  await assert.rejects(loader.fetch('https://example.invalid/v1/responses'), /同源/);
});

test('invalid FreeGG tokens are rejected before any request', async t => {
  const f = await fixture(t);
  assert.ok(f.plugin, 'FreeGG provider export is required');
  const method = f.plugin.auth.methods.find(entry => entry.id === 'session');
  for (const accessToken of ['', 'short', 'token with spaces']) {
    assert.equal((await method.authorize({ accessToken })).type, 'failed');
  }
  assert.equal(f.state.requests.length, 0);
});

test('FreeGG authorization reports rejected tokens and malformed profiles without saving an account', async t => {
  for (const state of [{ statusCode: 401 }, { statusCode: 403 }, { malformed: true }]) {
    const f = await fixture(t, state);
    assert.ok(f.plugin, 'FreeGG provider export is required');
    const result = await f.plugin.auth.methods.find(method => method.id === 'session').authorize({ accessToken: TOKEN });
    assert.equal(result.type, 'failed');
    assert.ok(result.error);
    assert.equal(result.panelToken, undefined);
  }
});

test('FreeGG rejects redirects instead of forwarding panel or model credentials', async t => {
  let foreignRequests = 0;
  const foreign = createServer((_request, response) => {
    foreignRequests++;
    reply(response, { data: [] });
  });
  await new Promise(resolve => foreign.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    foreign.closeAllConnections();
    await new Promise(resolve => foreign.close(resolve));
  });
  const f = await fixture(t, { redirect: `http://127.0.0.1:${foreign.address().port}/leak` });
  assert.ok(f.plugin, 'FreeGG provider export is required');
  for (const method of f.plugin.auth.methods.filter(entry => entry.id !== 'github')) {
    const result = await method.authorize({ accessToken: TOKEN, apiKey: API_KEY });
    assert.equal(result.type, 'failed');
  }
  const loader = await f.plugin.auth.loader(async () => ({ type: 'api', key: API_KEY }));
  const response = await loader.fetch(`${f.origin}/v1/responses`);
  assert.equal(response.status, 302);
  assert.equal(foreignRequests, 0);
});

test('FreeGG cannot send a model key to panel paths or reuse a removed account key', async t => {
  const f = await fixture(t);
  assert.ok(f.plugin, 'FreeGG provider export is required');
  let auth = { type: 'api', key: API_KEY };
  const loader = await f.plugin.auth.loader(async () => auth);
  await assert.rejects(loader.fetch(`${f.origin}/api/user/self`), /模型/);
  auth = undefined;
  await assert.rejects(loader.fetch(`${f.origin}/v1/responses`), /API Key/);
  assert.equal(f.state.requests.length, 0);
});

test('FreeGG does not report a claimed check-in from a balance increase alone', async t => {
  const f = await fixture(t, { allowance: true });
  assert.ok(f.plugin, 'FreeGG provider export is required');
  const oauthAuth = {
    type: 'oauth',
    refresh: REFRESH_COOKIE,
    expires: Date.now() + 3600_000,
    accountId: '51',
    metadata: { externalId: '51', identityLabel: 'freegg-fixture', lastQuota: 3750000 },
  };
  f.state.latestAuth = oauthAuth;
  const result = await f.plugin.auth.checkin(async () => oauthAuth);
  assert.equal(result.outcome, 'inactive');
  assert.equal(result.message, '标准签到未开放；每日自动补贴状态无法确认');
  assert.equal(f.state.refreshUserAgents?.length, 1);
  assert.ok(String(f.state.refreshUserAgents[0]).startsWith('codex_cli_rs/'));
  const fp = f.state.refreshFingerprints[0];
  assert.equal(fp.originator, 'codex_cli_rs');
  assert.equal(fp.windowId, fp.sessionId);
  const saved = f.saved[0];
  assert.equal(saved.id, 'freegg');
  assert.equal(saved.body.type, 'oauth');
  assert.equal(saved.body.refresh, NEXT_REFRESH_COOKIE);
  assert.equal(saved.body.access, ACCESS_TOKEN);
  assert.equal(saved.body.expires, f.state.lastBundle.access_expires_at * 1000);
  assert.equal(saved.body.metadata.lastQuota, 4000000);
  assert.equal(f.state.requests.some(request => request.path === '/api/user/checkin'), false);
});

test('FreeGG marks standard check-in inactive when FreeGG exposes no check-in receipt', async t => {
  const f = await fixture(t, { allowance: false });
  const oauthAuth = {
    type: 'oauth', refresh: REFRESH_COOKIE, expires: Date.now() + 3600_000,
    metadata: { lastQuota: 3750000 },
  };
  f.state.latestAuth = oauthAuth;
  const result = await f.plugin.auth.checkin(async () => oauthAuth);
  assert.equal(result.outcome, 'inactive');
  assert.equal(result.message, '标准签到未开放；每日自动补贴状态无法确认');
  assert.equal(f.state.requests.some(request => request.path === '/api/user/checkin'), false);
  assert.equal(f.state.refreshUserAgents?.length, 1);
});

test('FreeGG GitHub login rotates the session cookie and reports live balance', async t => {
  const f = await fixture(t);
  assert.ok(f.plugin, 'FreeGG provider export is required');
  const oauthAuth = {
    type: 'oauth', refresh: REFRESH_COOKIE, expires: Date.now() + 3600_000, accountId: '51',
    metadata: { externalId: '51', identityLabel: 'freegg-fixture', lastQuota: 3750000 },
  };
  f.state.latestAuth = oauthAuth;
  const result = await f.plugin.auth.usage(async () => oauthAuth);
  assert.equal(result.balance, '15.00 USD');
  assert.equal(result.user, 'freegg-fixture');
  const saved = f.saved[0];
  assert.equal(saved.id, 'freegg');
  assert.equal(saved.body.type, 'oauth');
  assert.equal(saved.body.refresh, NEXT_REFRESH_COOKIE);
  assert.equal(saved.body.access, ACCESS_TOKEN);
  assert.equal(saved.body.expires, f.state.lastBundle.access_expires_at * 1000);
  assert.equal(saved.body.metadata.lastQuota, 3750000);
  assert.equal(f.state.refreshUserAgents?.length, 1);
});

test('FreeGG uses the existing unexpired access token instead of rotating a fresh GitHub session', async t => {
  const f = await fixture(t, { checkinEnabled: true, checkedInToday: true });
  const auth = {
    type: 'oauth', refresh: REFRESH_COOKIE, access: ACCESS_TOKEN,
    expires: Date.now() + 30 * 24 * 3600_000,
    metadata: { externalId: '51', modelKey: API_KEY },
  };
  f.state.latestAuth = auth;

  const wallet = await f.plugin.auth.usage(async () => auth);

  assert.equal(wallet.balance, '15.00 USD');
  assert.equal(wallet.windows.find(window => window.name === '每日签到').display, '今日已签到');
  assert.equal(f.state.requests.find(request => request.path === '/api/user/self').authorization, `Bearer ${ACCESS_TOKEN}`);
  assert.equal(f.state.refreshCalls ?? 0, 0);
  assert.equal(f.saved.length, 0);
});

test('FreeGG refreshes only after the site rejects an expired access token', async t => {
  const expiredAccess = 'expired-' + 'x'.repeat(32);
  const f = await fixture(t, { expiredAccessTokens: [expiredAccess] });
  const auth = {
    type: 'oauth', refresh: REFRESH_COOKIE, access: expiredAccess,
    expires: Date.now() + 30 * 24 * 3600_000,
    metadata: { externalId: '51', modelKey: API_KEY },
  };
  f.state.latestAuth = auth;

  const wallet = await f.plugin.auth.usage(async () => auth);

  assert.equal(wallet.balance, '15.00 USD');
  assert.equal(f.state.requests.filter(request => request.path === '/api/user/self').length, 2);
  assert.equal(f.state.refreshCalls, 1);
  assert.equal(f.saved.at(-1).body.refresh, NEXT_REFRESH_COOKIE);
  assert.equal(f.saved.at(-1).body.expires, f.state.lastBundle.access_expires_at * 1000);
});

test('FreeGG keeps a rotated refresh cookie when the returned access token is already expired', async t => {
  for (const method of ['usage', 'checkin']) {
    const f = await fixture(t, {
      accessExpiresAt: Math.floor(Date.now() / 1000) - 60,
      expiredAccessTokens: [ACCESS_TOKEN],
    });
    const auth = {
      type: 'oauth', refresh: REFRESH_COOKIE, access: ACCESS_TOKEN,
      expires: Date.now() + 30 * 24 * 3600_000,
      metadata: { externalId: '51', modelKey: API_KEY },
    };
    f.state.latestAuth = auth;

    const result = await f.plugin.auth[method](async () => auth).catch(error => error);

    assert.equal(f.saved.length, 1);
    assert.equal(f.saved[0].body.refresh, NEXT_REFRESH_COOKIE);
    assert.equal(f.saved[0].body.access, ACCESS_TOKEN);
    assert.equal(f.saved[0].body.metadata.externalId, '51');
    assert.doesNotMatch(result.error ?? result.message, /登录会话已过期|重新用 GitHub 登录/);
    assert.equal(result.signIn, undefined);
  }
});

test('FreeGG check-in reads with the current access token and does not spend its refresh cookie', async t => {
  const f = await fixture(t, { checkinEnabled: true, checkedInToday: true });
  const auth = {
    type: 'oauth', access: ACCESS_TOKEN,
    expires: Date.now() + 30 * 24 * 3600_000,
    metadata: { externalId: '51' },
  };

  assert.deepEqual(await f.plugin.auth.checkin(async () => auth), { outcome: 'done', message: '今日已签到' });
  assert.equal(f.state.refreshCalls ?? 0, 0);
  assert.equal(f.saved.length, 0);
});

test('FreeGG exposes one-use rotating refresh sessions without background keepalive', async t => {
  const f = await fixture(t);
  assert.equal(f.plugin.auth.rotating, true);
  assert.equal(f.plugin.auth.keepAlive, false);
  assert.equal(f.plugin.auth.refreshLead, 60_000);
});

test('FreeGG rejects refresh conflicts and origin errors without calling a fresh login expired', async t => {
  for (const [refreshStatusCode, refreshErrorCode, expectedCode] of [
    [409, 'AUTH_REFRESH_RACE', 'refresh_conflict'],
    [409, 'AUTH_SESSION_MISMATCH', 'refresh_conflict'],
    [403, 'AUTH_ORIGIN_FORBIDDEN', 'needs_attention'],
    [401, undefined, 'error'],
  ]) {
    const f = await fixture(t, { refreshStatusCode, refreshErrorCode });
    const auth = { type: 'oauth', refresh: REFRESH_COOKIE };
    f.state.latestAuth = auth;
    await assert.rejects(f.plugin.auth.checkin(async () => auth), error => {
      assert.equal(error.code, expectedCode);
      assert.equal(error.signIn, undefined);
      assert.doesNotMatch(error.message, /已过期/);
      return true;
    });
    assert.equal(f.saved.length, 0);
    assert.equal(f.state.refreshUserAgents.length, 1);
  }
});

test('FreeGG keeps a fresh account when a profile query fails instead of rotating or logging it out', async t => {
  const f = await fixture(t, { selfStatusCode: 503 });
  const auth = {
    type: 'oauth', refresh: REFRESH_COOKIE, access: ACCESS_TOKEN, expires: Date.now() + 3600_000,
    metadata: { externalId: '51' },
  };
  f.state.latestAuth = auth;
  const wallet = await f.plugin.auth.usage(async () => auth);
  assert.ok(wallet.error);
  assert.doesNotMatch(wallet.error, /已过期/);
  assert.equal(f.state.refreshCalls ?? 0, 0);
  assert.equal(f.saved.length, 0);
});

test('FreeGG standard check-in disabled shows that automatic allowance status is unknown', async t => {
  const f = await fixture(t, { allowance: true });
  const oauthAuth = {
    type: 'oauth', refresh: REFRESH_COOKIE, expires: Date.now() + 3600_000,
    metadata: { externalId: '51', lastQuota: 3750000 },
  };
  f.state.latestAuth = oauthAuth;

  const first = await f.plugin.auth.usage(async () => oauthAuth);
  const allowance = first.windows.find(window => window.name === '每日签到');
  assert.equal(allowance.display, '标准签到未开放；每日自动补贴状态无法确认');

  f.state.latestAuth = f.saved[0].body;
  f.state.quota = f.state.quotaAfterAllowance;
  f.state.allowance = false;
  const secondRefresh = await f.plugin.auth.usage(async () => f.state.latestAuth);
  assert.equal(secondRefresh.windows.find(window => window.name === '每日签到').display,
    '标准签到未开放；每日自动补贴状态无法确认');
  assert.equal(f.state.requests.some(request => request.path === '/api/user/checkin'), false);
});

test('FreeGG displays the standard check-in status returned by the site', async t => {
  for (const [checkedInToday, expected] of [[true, '今日已签到'], [false, '今日未签到，请在 FreeGG 网站完成签到']]) {
    const f = await fixture(t, { checkinEnabled: true, checkedInToday });
    const oauthAuth = {
      type: 'oauth', refresh: REFRESH_COOKIE, expires: Date.now() + 3600_000,
      metadata: { externalId: '51', lastQuota: 3750000 },
    };
    f.state.latestAuth = oauthAuth;

    const wallet = await f.plugin.auth.usage(async () => oauthAuth);
    assert.equal(wallet.windows.find(window => window.name === '每日签到').display, expected);
    const checkinRequest = f.state.requests.find(request => request.path === '/api/user/checkin');
    assert.equal(checkinRequest.method, 'GET');
    assert.equal(checkinRequest.authorization, `Bearer ${ACCESS_TOKEN}`);
    assert.equal(f.state.requests.some(request => request.path === '/api/user/checkin' && request.method === 'POST'), false);
  }
});

test('FreeGG shows unknown when check-in status cannot be confirmed but keeps the balance', async t => {
  for (const state of [
    { checkinEnabled: true, checkedInToday: undefined },
    { checkinEnabled: true, checkedInToday: 'false' },
    { checkinEnabled: true, checkedInToday: 1 },
    { checkinEnabled: 'true', checkedInToday: true },
    { checkinEnabled: true, checkedInToday: true, checkinStatusFails: true },
  ]) {
    const f = await fixture(t, state);
    const oauthAuth = {
      type: 'oauth', refresh: REFRESH_COOKIE, expires: Date.now() + 3600_000,
      metadata: { externalId: '51', lastQuota: 3750000 },
    };
    f.state.latestAuth = oauthAuth;

    const wallet = await f.plugin.auth.usage(async () => oauthAuth);
    assert.equal(wallet.balance, '15.00 USD');
    assert.equal(wallet.windows.find(window => window.name === '每日签到').display, '无法确认今天是否已签到，请在 FreeGG 网站核对');
    assert.equal(f.saved.at(-1).body.refresh, NEXT_REFRESH_COOKIE);
  }
});

test('FreeGG manual-token balance displays the standard check-in status', async t => {
  const f = await fixture(t, { checkinEnabled: true, checkedInToday: true });
  const auth = await f.plugin.auth.methods.find(method => method.id === 'session').authorize({ accessToken: TOKEN });
  const wallet = await f.plugin.auth.usage(async () => auth);
  assert.equal(wallet.windows.find(window => window.name === '每日签到').display, '今日已签到');
});

test('FreeGG read-only token check-in reports site status without refreshing or submitting', async t => {
  const f = await fixture(t, { checkinEnabled: true, checkedInToday: true });
  const auth = await f.plugin.auth.methods.find(method => method.id === 'session').authorize({ accessToken: TOKEN });
  const result = await f.plugin.auth.checkin(async () => auth);
  assert.deepEqual(result, { outcome: 'done', message: '今日已签到' });
  assert.equal(f.state.refreshCalls ?? 0, 0);
  assert.equal(f.state.requests.filter(request => request.path === '/api/user/checkin').length, 1);
  assert.equal(f.state.requests.some(request => request.path === '/api/user/checkin' && request.method !== 'GET'), false);
});

test('FreeGG check-in hook reports the same explicit site state without submitting check-in', async t => {
  for (const [state, outcome, message] of [
    [{ checkinEnabled: true, checkedInToday: true }, 'done', '今日已签到'],
    [{ checkinEnabled: true, checkedInToday: false }, 'action_required', '今日未签到，请在 FreeGG 网站完成签到'],
    [{ checkinEnabled: true }, 'action_required', '无法确认今天是否已签到，请在 FreeGG 网站核对'],
    [{ checkinEnabled: true, checkinStatusFails: true }, 'action_required', '无法确认今天是否已签到，请在 FreeGG 网站核对'],
    [{ statusEndpointFails: true }, 'action_required', '无法确认今天是否已签到，请在 FreeGG 网站核对'],
  ]) {
    const f = await fixture(t, state);
    const auth = { type: 'oauth', refresh: REFRESH_COOKIE, metadata: { externalId: '51' } };
    f.state.latestAuth = auth;
    assert.deepEqual(await f.plugin.auth.checkin(async () => auth), { outcome, message });
    assert.equal(f.state.requests.some(request => request.path === '/api/user/checkin' && request.method !== 'GET'), false);
  }
});

test('FreeGG model-only accounts do not query panel balance or check-in', async t => {
  const f = await fixture(t);
  const auth = { type: 'api', key: API_KEY };
  const wallet = await f.plugin.auth.usage(async () => auth);
  assert.match(wallet.windows.find(window => window.name === '每日签到').display, /模型 Key 无法查询签到/);
  assert.equal((await f.plugin.auth.checkin(async () => auth)).outcome, 'inactive');
  assert.equal(f.state.requests.length, 0);
  assert.equal(f.state.refreshCalls ?? 0, 0);
});

test('FreeGG rejects an account replacement before querying or saving another account', async t => {
  for (const method of ['usage', 'checkin']) {
    const f = await fixture(t);
    const auth = { type: 'oauth', refresh: REFRESH_COOKIE, accountId: '51' };
    f.state.latestAuth = { ...auth, accountId: '52' };
    const result = await f.plugin.auth[method](async () => auth).catch(error => error);
    assert.match(result.error ?? result.message, /账号在操作期间已更换/);
    assert.equal(result.signIn, undefined);
    assert.equal(f.saved.length, 0);
    assert.equal(f.state.requests.length, 0);
    assert.equal(f.state.refreshCalls ?? 0, 0);
  }
});

test('FreeGG refuses a profile for another account without persisting or reading check-in', async t => {
  for (const method of ['usage', 'checkin']) {
    const f = await fixture(t, { accountId: 52, checkinEnabled: true });
    const auth = { type: 'oauth', refresh: REFRESH_COOKIE, metadata: { externalId: '51' } };
    f.state.latestAuth = auth;
    const result = await f.plugin.auth[method](async () => auth).catch(error => error);
    assert.match(result.error ?? result.message, /另一个账号/);
    assert.equal(f.saved.length, 0);
    assert.equal(f.state.requests.some(request => request.path === '/api/user/checkin'), false);
  }
});

test('FreeGG preserves rotated credentials when the profile request temporarily fails', async t => {
  for (const method of ['usage', 'checkin']) {
    const f = await fixture(t, { selfStatusCode: 503, checkinEnabled: true });
    const auth = { type: 'oauth', refresh: REFRESH_COOKIE, metadata: { externalId: '51', modelKey: API_KEY } };
    f.state.latestAuth = auth;
    const result = await f.plugin.auth[method](async () => auth).catch(error => error);
    assert.ok(result.error ?? result.message);
    assert.equal(result.balance, undefined);
    assert.equal(f.saved.length, 1);
    assert.equal(f.saved[0].body.refresh, NEXT_REFRESH_COOKIE);
    assert.equal(f.saved[0].body.access, ACCESS_TOKEN);
    assert.equal(f.saved[0].body.metadata.modelKey, API_KEY);
    assert.equal(f.state.requests.some(request => request.path === '/api/user/checkin'), false);
  }
});

test('FreeGG preserves rotated credentials when the profile response has no valid account id', async t => {
  for (const method of ['usage', 'checkin']) {
    const f = await fixture(t, { selfMalformed: true, checkinEnabled: true });
    const auth = { type: 'oauth', refresh: REFRESH_COOKIE, metadata: { externalId: '51', modelKey: API_KEY } };
    f.state.latestAuth = auth;
    const result = await f.plugin.auth[method](async () => auth).catch(error => error);
    assert.match(result.error ?? result.message, /有效的账号 ID/);
    assert.equal(f.saved.length, 1);
    assert.equal(f.saved[0].body.refresh, NEXT_REFRESH_COOKIE);
    assert.equal(f.saved[0].body.access, ACCESS_TOKEN);
    assert.equal(f.saved[0].body.metadata.modelKey, API_KEY);
    assert.equal(f.state.requests.some(request => request.path === '/api/user/checkin'), false);
  }
});

test('FreeGG preserves cancellation instead of reporting an unknown check-in state', async t => {
  for (const method of ['usage', 'checkin']) {
    const controller = new AbortController();
    const f = await fixture(t, { checkinEnabled: true, onCheckinRequest: () => controller.abort() });
    const auth = { type: 'oauth', refresh: REFRESH_COOKIE, metadata: { externalId: '51' } };
    f.state.latestAuth = auth;
    const result = await f.plugin.auth[method](async () => auth, undefined, { signal: controller.signal }).catch(error => error);
    assert.equal(result.error ?? result.message, '操作已取消');
    assert.equal(f.saved.at(-1).body.refresh, NEXT_REFRESH_COOKIE);
  }
});

test('FreeGG GitHub check-in without a session cookie is ineligible and never calls refresh', async t => {
  const f = await fixture(t);
  const result = await f.plugin.auth.checkin(async () => ({ type: 'oauth', expires: 0 }));
  assert.equal(result.outcome, 'ineligible');
  assert.equal(f.state.refreshUserAgents?.length ?? 0, 0);
});

test('FreeGG session expiry surfaces as expired and keeps the old cookie', async t => {
  const f = await fixture(t, { refreshStatusCode: 401, refreshErrorCode: 'AUTH_SESSION_REVOKED' });
  const oauthAuth = { type: 'oauth', refresh: REFRESH_COOKIE, expires: Date.now() + 3600_000 };
  f.state.latestAuth = oauthAuth;
  await assert.rejects(
    f.plugin.auth.checkin(async () => oauthAuth),
    error => error?.signIn === 'expired'
  );
  assert.equal(f.saved.length, 0);
});

test('FreeGG auth.refresh rotates the cookie for due oauth accounts only', async t => {
  const f = await fixture(t);
  const due = { type: 'oauth', refresh: REFRESH_COOKIE, expires: Date.now() - 1000 };
  f.state.latestAuth = due;
  const renewed = await f.plugin.auth.refresh(due);
  assert.equal(renewed.refresh, NEXT_REFRESH_COOKIE);
  assert.ok(renewed.expires > Date.now());
  assert.equal(typeof renewed.access, 'string');
  assert.equal(f.saved[0]?.body?.refresh, NEXT_REFRESH_COOKIE);
  const apiAuth = { type: 'api', key: API_KEY };
  assert.deepEqual(await f.plugin.auth.refresh(apiAuth), {});
});

test('FreeGG oauth models discover an enabled token key and load the catalog', async t => {
  const f = await fixture(t, {
    tokens: [{ id: 7, status: 1, key: '', fullKey: API_KEY, unlimited_quota: true, expired_time: -1 }],
  });
  assert.ok(f.plugin, 'FreeGG provider export is required');
  const oauthAuth = {
    type: 'oauth', refresh: REFRESH_COOKIE, expires: Date.now() + 3600_000,
    access: ACCESS_TOKEN, accountId: '51', metadata: { externalId: '51' },
  };
  f.state.latestAuth = oauthAuth;
  const models = await f.plugin.provider.models({}, { auth: oauthAuth });
  assert.deepEqual(Object.keys(models), ['gpt-fixture']);
  const tokenKeyCalls = f.state.requests.filter(request => request.path === '/api/token/7/key');
  assert.equal(tokenKeyCalls.length, 1);
  assert.equal(tokenKeyCalls[0].authorization, `Bearer ${ACCESS_TOKEN}`);
  const saved = f.saved.at(-1);
  assert.equal(saved?.body?.metadata?.modelKey, API_KEY);
});

test('FreeGG oauth models prefer an existing metadata key and skip discovery', async t => {
  const f = await fixture(t);
  const oauthAuth = {
    type: 'oauth', refresh: REFRESH_COOKIE, expires: Date.now() + 3600_000,
    access: ACCESS_TOKEN, accountId: '51', metadata: { externalId: '51', modelKey: API_KEY },
  };
  f.state.latestAuth = oauthAuth;
  const models = await f.plugin.provider.models({}, { auth: oauthAuth });
  assert.deepEqual(Object.keys(models), ['gpt-fixture']);
  assert.equal(f.state.requests.filter(request => request.path.startsWith('/api/token')).length, 0);
});

test('FreeGG oauth models skip disabled or expired tokens and report the empty result', async t => {
  const f = await fixture(t, {
    tokens: [
      { id: 1, status: 2, key: '', fullKey: API_KEY, expired_time: -1 },
      { id: 2, status: 1, key: '', fullKey: API_KEY, expired_time: Math.floor(Date.now() / 1000) - 100 },
      { id: 3, status: 1, key: '', fullKey: API_KEY, expired_time: -1 },
    ],
    maskTokenKeys: false,
  });
  const oauthAuth = {
    type: 'oauth', refresh: REFRESH_COOKIE, expires: Date.now() + 3600_000,
    access: ACCESS_TOKEN, accountId: '51', metadata: { externalId: '51' },
  };
  f.state.latestAuth = oauthAuth;
  const models = await f.plugin.provider.models({}, { auth: oauthAuth });
  assert.deepEqual(Object.keys(models), ['gpt-fixture']);
  assert.ok(f.state.requests.some(request => request.path === '/api/token/3/key'));
  assert.ok(!f.state.requests.some(request => request.path === '/api/token/1/key'));
  assert.ok(!f.state.requests.some(request => request.path === '/api/token/2/key'));
});

test('FreeGG oauth models surface the key rate limit with retry seconds', async t => {
  const f = await fixture(t, {
    tokens: [{ id: 9, status: 1, key: 'masked', fullKey: API_KEY, expired_time: -1 }],
    keyRateLimited: 257,
  });
  const oauthAuth = {
    type: 'oauth', refresh: REFRESH_COOKIE, expires: Date.now() + 3600_000,
    access: ACCESS_TOKEN, accountId: '51', metadata: { externalId: '51' },
  };
  f.state.latestAuth = oauthAuth;
  const error = await f.plugin.provider.models({}, { auth: oauthAuth }).catch(e => e);
  assert.match(error?.message ?? '', /257|限流/);
  assert.equal(error?.code ?? error?.name, 'error');
});
