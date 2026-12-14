import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as plugins from '../index.mjs';

const TOKEN = 'legacy-openminds-session-' + 's'.repeat(24);
const REFRESH = 'legacy-openminds-refresh-' + 'r'.repeat(24);
const RENEWED = 'renewed-openminds-session-' + 'n'.repeat(24);
const NEXT_REFRESH = 'renewed-openminds-refresh-' + 't'.repeat(24);
const MODEL_KEY = 'sk-legacy-openminds-' + 'k'.repeat(24);
const EMAIL = 'legacy@example.test';
const nativeFetch = globalThis.fetch;

function reply(response, value, status = 200) {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(value));
}

async function fixture(t, initial = {}) {
  const state = {
    enabled: true,
    claimed: false,
    available: 5,
    balance: 20.99,
    identity: EMAIL,
    requests: [],
    posts: 0,
    refreshPosts: 0,
    lockCalls: 0,
    ...initial,
  };
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const path = new URL(request.url, 'http://localhost').pathname;
    const token = request.headers.authorization?.slice(7);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    state.requests.push({ method: request.method, path, token, headers: request.headers, body });
    if (state.expired && token === TOKEN && request.method === 'GET' &&
        (path === '/api/v1/auth/me' || path === '/claim/api/status')) {
      return reply(response, { code: 401 }, 401);
    }
    if (state.expiredProfile && token === TOKEN && path === '/api/v1/user/profile') {
      return reply(response, { code: 401 }, 401);
    }
    if (path === '/api/v1/auth/me') {
      return reply(response, { code: 0, data: { id: 17, email: state.identity, username: 'legacy-user', balance: state.balance } });
    }
    if (path === '/api/v1/auth/refresh') {
      state.refreshPosts++;
      return reply(response, { code: 0, data: { access_token: RENEWED, refresh_token: NEXT_REFRESH, expires_in: 3600 } });
    }
    if (path === '/api/v1/user/profile') {
      return reply(response, { code: 0, data: { id: 17, email: state.identity, balance: state.balance } });
    }
    if (path.startsWith('/api/v1/usage/')) {
      return reply(response, { code: 0, data: { today_actual_cost: 0, total_actual_cost: 0, today_requests: 0, today_tokens: 0 } });
    }
    if (path === '/claim/api/status') {
      return reply(response, {
        enabled: state.enabled,
        claimed_today: state.claimed,
        claimed_amount: state.claimed ? 5 : 0,
        available: state.available,
        balance: state.balance,
        next_reset_at: '2026-12-09T00:00:00+08:00',
      });
    }
    if (path.startsWith('/claim/api/daily')) {
      state.posts++;
      if (state.redirectClaim && path === '/claim/api/daily') {
        response.writeHead(307, { location: '/claim/api/daily/' });
        return response.end();
      }
      if (state.dropPostResponse) {
        state.claimed = true;
        response.destroy();
        return;
      }
      if (!state.unconfirmedPost) state.claimed = true;
      return reply(response, { amount: 5 });
    }
    if (path === '/v1/usage') return reply(response, { balance: state.balance, unit: 'USD', usage: {} });
    if (path === '/v1/models') return reply(response, { data: [{ id: 'gpt-6.1-sol' }] });
    return reply(response, { error: `Unexpected fixture request: ${request.method} ${path}` }, 404);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const originalFetch = nativeFetch;
  globalThis.fetch = (input, init) => {
    const request = new Request(input, init);
    const source = new URL(request.url);
    return originalFetch(new Request(new URL(source.pathname + source.search, origin), request));
  };
  const directory = await mkdtemp(join(tmpdir(), 'magpie-xingchi-openminds-'));
  const saved = [];
  const input = { directory, client: { auth: {
    async set({ path, body }) {
      saved.push({ id: path.id, body: structuredClone(body) });
    },
    async lock(_options, work) {
      state.lockCalls++;
      const latest = state.latestAuth ?? {
        type: 'api',
        key: state.latestKey ?? MODEL_KEY,
        accountId: EMAIL,
        metadata: { email: EMAIL, accessToken: TOKEN, refreshToken: REFRESH },
      };
      return work(structuredClone(latest));
    },
  } } };
  const plugin = await plugins.OpenMindsPlugin(input, {});
  const auth = {
    type: 'api',
    key: MODEL_KEY,
    accountId: EMAIL,
    metadata: { email: EMAIL, accessToken: TOKEN, refreshToken: REFRESH },
  };
  t.after(async () => {
    globalThis.fetch = nativeFetch;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  return { plugin, auth, state, saved };
}

test('combined plugin keeps the existing providers and adds 12ZX', async () => {
  const factories = [
    ['xingchi', plugins.XingchiPlugin],
    ['chatflowsai', plugins.ChatflowsAIPlugin],
    ['omniai', plugins.OmniAIPlugin],
    ['apifuli', plugins.ApifuliPlugin],
    ['apikey-casa', plugins.ApikeyCasaPlugin],
    ['qingxiang', plugins.QingxiangPlugin],
    ['openminds', plugins.OpenMindsPlugin],
    ['freegg', plugins.FreeggPlugin],
    ['yonghe', plugins.YonghePlugin],
    ['jarvisai', plugins.JarvisAIPlugin],
    ['twelvezx', plugins.TwelveZXPlugin],
  ];
  const ids = [];
  for (const [, factory] of factories) {
    assert.equal(typeof factory, 'function');
  }
  for (const [id, factory] of factories) {
    const plugin = await factory({ directory: tmpdir() });
    ids.push(plugin.provider.id);
    assert.equal(plugin.auth.provider, id);
  }
  assert.deepEqual(ids.sort(), ['apifuli', 'apikey-casa', 'chatflowsai', 'freegg', 'jarvisai', 'omniai', 'openminds', 'qingxiang', 'twelvezx', 'xingchi', 'yonghe']);
});

test('OpenMinds claims once, confirms with a read, and accepts the installed legacy account fields', async t => {
  const f = await fixture(t);
  const [first, second] = await Promise.all([
    f.plugin.auth.checkin(async () => f.auth),
    f.plugin.auth.checkin(async () => f.auth),
  ]);
  assert.equal(first.outcome, 'claimed');
  assert.equal(first.credit, 5);
  assert.equal(first.until, '2026-12-08T16:00:00.000Z');
  assert.equal(second.outcome, 'claimed');
  assert.equal(f.state.posts, 1);
  assert.equal(f.state.requests.filter(request => request.method === 'GET' && request.path === '/claim/api/status').length, 2);
  assert.equal(f.state.requests.find(request => request.path === '/api/v1/auth/me').token, TOKEN);
});

test('paused, already-claimed, and full OpenMinds accounts never submit a claim', async t => {
  for (const [state, outcome] of [
    [{ enabled: false }, 'inactive'],
    [{ claimed: true }, 'done'],
    [{ available: 0 }, 'ineligible'],
  ]) {
    const f = await fixture(t, state);
    const result = await f.plugin.auth.checkin(async () => f.auth);
    assert.equal(result.outcome, outcome);
    assert.equal(f.state.posts, 0);
  }
});

test('OpenMinds renews an expired legacy session before claiming and preserves its model key', async t => {
  const f = await fixture(t, { expired: true });
  const result = await f.plugin.auth.checkin(async () => f.auth);
  assert.equal(result.outcome, 'claimed');
  assert.equal(f.state.posts, 1);
  assert.equal(f.state.refreshPosts, 1);
  assert.equal(f.saved.length, 1);
  assert.equal(f.saved[0].id, 'openminds');
  assert.equal(f.saved[0].body.key, MODEL_KEY);
  assert.equal(f.saved[0].body.metadata.accessToken, RENEWED);
  assert.equal(f.saved[0].body.metadata.refreshToken, NEXT_REFRESH);
});

test('OpenMinds renewal merges into the latest API account stored under the host lock', async t => {
  const replacementKey = 'sk-updated-openminds-' + 'u'.repeat(24);
  const f = await fixture(t, { expired: true, latestKey: replacementKey });
  const result = await f.plugin.auth.checkin(async () => f.auth);
  assert.equal(result.outcome, 'claimed');
  assert.equal(f.state.lockCalls, 1);
  assert.equal(f.saved[0].body.key, replacementKey);
  assert.equal(f.saved[0].body.metadata.accessToken, RENEWED);
});

test('OpenMinds browser OAuth accounts keep their stored access key during check-in renewal', async t => {
  const f = await fixture(t, { expired: true });
  const oauthAuth = {
    type: 'oauth',
    access: MODEL_KEY,
    refresh: REFRESH,
    expires: Date.now() + 3600000,
    panelToken: TOKEN,
    accountId: EMAIL,
    metadata: { email: EMAIL, refreshToken: REFRESH },
  };
  f.state.latestAuth = oauthAuth;
  const result = await f.plugin.auth.checkin(async () => oauthAuth);
  assert.equal(result.outcome, 'claimed');
  assert.equal(f.saved[0].body.type, 'oauth');
  assert.equal(f.saved[0].body.access, MODEL_KEY);
  assert.equal(f.saved[0].body.panelToken, RENEWED);
  assert.equal(f.saved[0].body.refresh, NEXT_REFRESH);
});

test('a lost OpenMinds claim response is resolved by GET and never replayed', async t => {
  const f = await fixture(t, { dropPostResponse: true });
  const result = await f.plugin.auth.checkin(async () => f.auth);
  assert.equal(result.outcome, 'done');
  assert.equal(f.state.posts, 1);
  assert.equal(f.state.requests.filter(request => request.method === 'GET' && request.path === '/claim/api/status').length, 2);
});

test('OpenMinds UI header is limited to /api/v1 requests', async t => {
  const f = await fixture(t);
  await f.plugin.auth.checkin(async () => f.auth);
  await f.plugin.provider.models({}, { auth: { key: MODEL_KEY } });
  for (const request of f.state.requests) {
    const uiRequest = request.path.startsWith('/api/v1/');
    assert.equal(request.headers['x-user-ui-request'], uiRequest ? '1' : undefined, `${request.method} ${request.path}`);
  }
});

test('a changed OpenMinds account identity cannot refresh or claim', async t => {
  const f = await fixture(t, { identity: 'other@example.test' });
  const result = await f.plugin.auth.checkin(async () => f.auth);
  assert.equal(result.outcome, 'failed');
  assert.equal(f.state.posts, 0);
  assert.equal(f.state.refreshPosts, 0);
});

test('an accepted but unconfirmed OpenMinds claim is not reported as a reward or retried', async t => {
  const f = await fixture(t, { unconfirmedPost: true });
  const result = await f.plugin.auth.checkin(async () => f.auth);
  assert.equal(result.outcome, 'failed');
  assert.match(result.message, /已提交.*未确认/);
  assert.equal(result.credit, undefined);
  assert.equal(f.state.posts, 1);
});

test('an OpenMinds claim POST never follows a redirect and is not replayed', async t => {
  const f = await fixture(t, { redirectClaim: true });
  const result = await f.plugin.auth.checkin(async () => f.auth);
  assert.equal(result.outcome, 'failed');
  assert.equal(f.state.posts, 1);
  assert.equal(f.state.requests.filter(request => request.path.startsWith('/claim/api/daily')).length, 1);
});

test('OpenMinds usage renewal rejects a refreshed session for another identity', async t => {
  const f = await fixture(t, { expiredProfile: true, identity: 'other@example.test' });
  await f.plugin.auth.usage(async () => f.auth);
  assert.equal(f.state.refreshPosts, 1);
  assert.equal(f.saved.length, 0);
});

test('OpenMinds auth.refresh rejects a refreshed session for another identity', async t => {
  const f = await fixture(t, { identity: 'other@example.test' });
  const renewed = await f.plugin.auth.refresh(f.auth);
  assert.deepEqual(renewed, {});
  assert.equal(f.saved.length, 0);
});

test('OpenMinds will not renew a session when the legacy account has no identity anchor', async t => {
  const f = await fixture(t, { expired: true });
  const unanchored = {
    type: 'api',
    key: MODEL_KEY,
    metadata: { accessToken: TOKEN, refreshToken: REFRESH },
  };
  const result = await f.plugin.auth.checkin(async () => unanchored);
  assert.equal(result.outcome, 'failed');
  assert.equal(f.state.refreshPosts, 0);
  assert.equal(f.state.posts, 0);
});

test('OpenMinds cannot save or claim if the account identity changed under its host lock', async t => {
  const f = await fixture(t, { expired: true });
  f.state.latestAuth = {
    ...f.auth,
    accountId: 'replacement@example.test',
    metadata: { ...f.auth.metadata, email: 'replacement@example.test' },
  };
  const result = await f.plugin.auth.checkin(async () => f.auth);
  assert.equal(result.outcome, 'failed');
  assert.equal(f.saved.length, 0);
  assert.equal(f.state.posts, 0);
});

test('OpenMinds usage and auth.refresh cannot rotate a session without a stored identity', async t => {
  const f = await fixture(t, { expiredProfile: true });
  const unanchored = {
    type: 'api',
    key: MODEL_KEY,
    metadata: { accessToken: TOKEN, refreshToken: REFRESH },
  };
  await f.plugin.auth.usage(async () => unanchored);
  assert.deepEqual(await f.plugin.auth.refresh(unanchored), {});
  assert.equal(f.state.refreshPosts, 0);
  assert.equal(f.saved.length, 0);
});

test('OpenMinds checkin rejects a refresh token belonging to another account', async t => {
  const f = await fixture(t, { expired: true, identity: 'other@example.test' });
  const result = await f.plugin.auth.checkin(async () => f.auth);
  assert.equal(result.outcome, 'failed');
  assert.equal(f.saved.length, 0);
  assert.equal(f.state.posts, 0);
});
