import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as plugins from '../index.mjs';
import { createTwelveZXPlugin } from '../twelvezx.mjs';

const ORIGIN = 'https://api.12zx.net';
const ACCESS = 'fixture-12zx-access-token';
const REFRESH = 'fixture-12zx-refresh-cookie';
const RENEWED_ACCESS = 'fixture-12zx-renewed-access';
const NEXT_REFRESH = 'fixture-12zx-next-refresh-cookie';

function today() {
  return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function json(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function fixture(options = {}) {
  const state = {
    enabled: true,
    siteEnabled: true,
    checked: false,
    sameDayRecord: false,
    amountAwarded: 1200,
    postMode: '',
    identity: '77',
    selfStatus: 200,
    requests: [],
    saved: [],
    posts: 0,
    latestAuth: null,
    quota: 3750000,
    quotaPerUnit: 250000,
    ...options,
  };
  const fetchImpl = async target => {
    const request = target instanceof Request ? target : new Request(target);
    const url = new URL(request.url);
    const entry = {
      method: request.method,
      path: url.pathname,
      headers: Object.fromEntries(request.headers.entries()),
      body: await request.clone().text(),
    };
    state.requests.push(entry);

    if (url.origin !== ORIGIN) throw new Error(`unexpected origin ${url.origin}`);
    if (url.pathname === '/v1/models' && request.method === 'GET') {
      assert.equal(request.headers.get('authorization'), 'Bearer fixture-12zx-model-key');
      assert.equal(request.headers.get('cookie'), null);
      return json({ data: [{ id: 'gpt-6.1-sol' }] });
    }
    if (request.headers.get('authorization') !== ACCESS &&
        request.headers.get('authorization') !== RENEWED_ACCESS &&
        url.pathname !== '/api/status' && url.pathname !== '/api/user/auth/refresh') {
      return json({ success: false, message: 'unauthorized' }, 401);
    }
    if (url.pathname === '/api/status') {
      return json({ success: true, data: { checkin_enabled: state.siteEnabled, quota_per_unit: state.quotaPerUnit } });
    }
    if (url.pathname === '/api/user/auth/refresh' && request.method === 'POST') {
      assert.equal(request.headers.get('cookie'), `new_api_refresh=${REFRESH}`);
      assert.equal(request.headers.get('origin'), ORIGIN);
      return json({ success: true, data: {
        access_token: RENEWED_ACCESS,
        session: { expires_at: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60 },
        user: { id: Number(state.identity), username: 'fixture-user' },
      } }, 200, { 'set-cookie': `new_api_refresh=${NEXT_REFRESH}; Path=/api/user/auth; HttpOnly; Secure` });
    }
    if (url.pathname === '/api/user/self' && request.method === 'GET') {
      if (state.selfStatus !== 200) {
        return json({ success: false, message: 'expired' }, state.selfStatus);
      }
      return json({ success: true, data: { id: Number(state.identity), username: 'fixture-user', quota: state.quota } });
    }
    if (url.pathname === '/api/user/checkin' && request.method === 'GET') {
      const advanceClock = state.advanceOnCheckinGet;
      state.advanceOnCheckinGet = undefined;
      advanceClock?.();
      const records = state.checked || state.sameDayRecord
        ? [{ checkin_date: today(), amount_awarded: state.amountAwarded }]
        : [];
      return json({ success: true, data: { enabled: state.enabled, today_checked_in: state.checked, records } });
    }
    if (url.pathname === '/api/user/checkin' && request.method === 'POST') {
      state.posts++;
      if (state.postMode === 'drop') throw new Error('fixture network interruption');
      if (state.postMode === 'captcha') {
        return json({ success: false, message: 'Turnstile captcha required' }, 403);
      }
      state.checked = true;
      return json({ success: true, data: { amount_awarded: state.amountAwarded } });
    }
    return json({ success: false, message: `unexpected request ${request.method} ${url.pathname}` }, 404);
  };

  const auth = {
    type: 'oauth',
    access: ACCESS,
    refresh: REFRESH,
    expires: Date.now() + 5 * 60_000,
    accountId: state.identity,
    metadata: { externalId: state.identity, identityLabel: 'fixture-user' },
  };
  state.latestAuth ??= auth;
  const authClient = {
    async lock(_path, work) {
      return work(structuredClone(state.latestAuth));
    },
    async set({ path, body }) {
      assert.equal(path.id, 'twelvezx');
      const saved = structuredClone(body);
      state.saved.push(saved);
      state.latestAuth = saved;
    },
  };
  const input = { directory: options.directory, client: { auth: authClient } };
  const plugin = createTwelveZXPlugin(input, {}, {
    fetchImpl,
    async browserLogin() { return { port: 9222, close: async () => {} }; },
    async captureLogin() { return {}; },
  });
  return { state, auth, authClient, plugin, fetchImpl };
}

test('12ZX registers model, balance and check-in capabilities independently', async () => {
  const f = fixture();
  const plugin = await f.plugin;
  assert.equal(typeof plugins.TwelveZXPlugin, 'function');
  assert.equal(plugin.provider.id, 'twelvezx');
  assert.equal(plugin.auth.provider, 'twelvezx');
  assert.equal(plugin.auth.rotating, true);
  assert.deepEqual(plugin.auth.methods.map(method => method.id), ['web', 'key']);
  assert.equal(typeof plugin.auth.checkin, 'function');
  assert.equal(typeof plugin.auth.usage, 'function');
  assert.equal(typeof plugin.provider.models, 'function');
  assert.equal(typeof plugin.auth.loader, 'function');
});

test('12ZX queries balance for an existing web login without signing in or submitting check-in', async () => {
  const f = fixture();
  const plugin = await f.plugin;
  const result = await plugin.auth.usage(async () => f.auth);
  assert.equal(result.balance, '15.00 USD');
  assert.deepEqual(result.windows, [{ name: '账户余额', balance: 15, unit: 'USD' }]);
  assert.equal(f.state.posts, 0);
  assert.equal(f.state.saved.length, 0);
  assert.deepEqual(f.state.requests.map(request => request.path), ['/api/user/self', '/api/status']);
});

test('12ZX API-only accounts explain how to enable balance without using the key as a panel token', async () => {
  const f = fixture();
  const result = await (await f.plugin).auth.usage(async () => ({ type: 'api', key: 'model-fixture' }));
  assert.match(result.windows[0].display, /网页登录/);
  assert.equal(f.state.requests.length, 0);
});

for (const invalid of [{ quota: null }, { quota: -1 }, { quotaPerUnit: 0 }, { quotaPerUnit: null }]) {
  test(`12ZX rejects unconfirmed balance values ${JSON.stringify(invalid)}`, async () => {
    const f = fixture(invalid);
    const result = await (await f.plugin).auth.usage(async () => f.auth);
    assert.match(result.error, /余额|换算/);
    assert.deepEqual(result.windows, []);
    assert.equal(f.state.posts, 0);
  });
}

test('12ZX balance rejects a changed locked account without querying or expiring it', async () => {
  const f = fixture({ latestAuth: { type: 'oauth', access: ACCESS, accountId: 'other' } });
  const result = await (await f.plugin).auth.usage(async () => f.auth);
  assert.match(result.error, /账号.*变化/);
  assert.equal(result.signIn, undefined);
  assert.equal(f.state.requests.length, 0);
});

test('12ZX expired balance token requests a new login and never submits check-in', async () => {
  const f = fixture({ selfStatus: 401 });
  const result = await (await f.plugin).auth.usage(async () => f.auth);
  assert.equal(result.signIn, 'expired');
  assert.deepEqual(result.windows, []);
  assert.equal(f.state.posts, 0);
});

test('12ZX does not proactively refresh an access-only login with unknown expiry', async () => {
  const f = fixture({ latestAuth: {
    type: 'oauth', access: ACCESS, refresh: '', expires: 0, accountId: '77',
    metadata: { externalId: '77' },
  } });
  const plugin = await f.plugin;

  assert.deepEqual(await plugin.auth.refresh(f.state.latestAuth), {});
  assert.equal(f.state.requests.length, 0);
});

test('12ZX website login verifies identity even when the check-in endpoint is unavailable', async () => {
  const f = fixture();
  let browserArgs;
  let captureArgs;
  let closed = 0;
  const plugin = await createTwelveZXPlugin({}, {}, {
    fetchImpl: request => new URL(request.url).pathname === '/api/user/checkin'
      ? json({ success: false }, 503) : f.fetchImpl(request),
    async browserLogin(...args) {
      browserArgs = args;
      return { port: 9222, close: async () => { closed++; } };
    },
    async captureLogin(...args) {
      captureArgs = args;
      return {
        accessToken: ACCESS,
        refreshToken: REFRESH,
      };
    },
  });
  const method = plugin.auth.methods[0];
  const started = await method.authorize({});

  assert.equal(browserArgs[0], `${ORIGIN}/login`);
  assert.equal(browserArgs[1].targetPrefix, `${ORIGIN}/`);
  assert.match(captureArgs[0].port.toString(), /9222/);
  assert.equal(started.opened, true);
  assert.equal(started.method, 'auto');
  assert.match(started.instructions, /浏览器/);
  const result = await started.callback();

  assert.equal(result.type, 'success');
  assert.equal(result.access, ACCESS);
  assert.equal(result.refresh, REFRESH);
  assert.equal(result.accountId, '77');
  assert.equal(result.metadata.externalId, '77');
  assert.equal(closed, 1);
  assert.deepEqual(f.state.requests.map(request => `${request.method} ${request.path}`), [
    'GET /api/user/self',
  ]);
  assert.equal(f.state.requests.every(request => request.headers.authorization === ACCESS), true);
});

test('12ZX saves an access-token-only login after confirming the website identity', async () => {
  const { state, authorize } = await loginFixture({
    capture: () => ({ accessToken: ACCESS }),
  });
  const started = await authorize();
  const result = await started.callback();

  assert.equal(result.type, 'success');
  assert.equal(result.access, ACCESS);
  assert.equal(result.refresh, '');
  assert.equal(result.expires, 0, 'an opaque site token has no invented expiry');
  assert.equal(result.accountId, '77');
  assert.deepEqual(state.requests.map(request => request.path), ['/api/user/self']);
  assert.equal(state.closed, 1);
});

test('12ZX web login optionally pairs a model key without using it for panel authentication', async () => {
  const { state, authorize } = await loginFixture({ capture: () => ({ accessToken: ACCESS }) });
  const modelKey = 'fixture-12zx-model-key';
  const result = await (await authorize({ apiKey: modelKey })).callback();
  assert.equal(result.type, 'success');
  assert.equal(result.metadata.modelKey, modelKey);
  assert.equal(result.access, ACCESS);
  assert.equal(state.requests[1].headers.authorization, ACCESS);
  assert.equal(state.requests[0].path, '/v1/models');
  assert.equal(state.closed, 1);
});

for (const expired of [false, true]) {
  test(`12ZX ${expired ? 'rejects an expired' : 'preserves a known expiry for an'} access-only JWT`, async () => {
    const expiresAt = Math.floor(Date.now() / 1000) + (expired ? -60 : 3600);
    const token = `fixture.${Buffer.from(JSON.stringify({ exp: expiresAt })).toString('base64url')}.signature`;
    const { state, authorize } = await loginFixture({
      capture: () => ({ accessToken: token }),
      async fetchImpl(request) {
        assert.equal(new URL(request.url).pathname, '/api/user/self');
        assert.equal(request.headers.get('authorization'), token);
        return json({ success: true, data: { id: 77 } });
      },
    });
    const started = await authorize();
    const result = await started.callback();

    assert.equal(result.type, expired ? 'failed' : 'success');
    if (expired) assert.match(result.error, /令牌已过期/);
    else assert.equal(result.expires, expiresAt * 1000);
    assert.equal(state.closed, 1);
  });
}

async function loginFixture({ capture, fetchImpl, onOpen } = {}) {
  const f = fixture();
  const state = { opened: 0, closed: 0, requests: f.state.requests };
  const plugin = await createTwelveZXPlugin({}, {}, {
    fetchImpl: fetchImpl ?? f.fetchImpl,
    async browserLogin() {
      state.opened++;
      onOpen?.();
      return { port: 9222, async close() { state.closed++; } };
    },
    async captureLogin(_session, { signal }) {
      state.captureSignal = signal;
      return capture ? capture(signal) : { accessToken: ACCESS, refreshToken: REFRESH };
    },
  });
  return { state, authorize: plugin.auth.methods[0].authorize };
}

test('12ZX skips opening the login window on pre-cancel and closes a late window on mid-launch cancel', async () => {
  const controller = new AbortController();
  const { state, authorize } = await loginFixture({ onOpen: () => controller.abort() });
  assert.equal((await authorize(undefined, { signal: AbortSignal.abort() })).type, 'failed');
  assert.equal(state.opened, 0);
  assert.equal((await authorize(undefined, { signal: controller.signal })).type, 'failed');
  assert.equal(state.opened, 1);
  assert.equal(state.closed, 1);
  assert.equal(state.captureSignal, undefined);
});

test('12ZX closes a timed-out window without a host callback and preserves the timeout for a late callback', async () => {
  const { state, authorize } = await loginFixture({ capture: async () => { throw new Error('登录超时'); } });
  const started = await authorize();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.closed, 1);
  const result = await started.callback();
  assert.equal(result.type, 'failed');
  assert.match(result.error, /登录超时/);
  assert.equal(state.closed, 1);
  assert.equal(state.requests.length, 0);
});

test('12ZX closes a completed window before callback and rejects a pre-cancelled callback', async () => {
  const { state, authorize } = await loginFixture();
  const started = await authorize();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.closed, 1);
  const result = await started.callback(undefined, { signal: AbortSignal.abort() });
  assert.equal(result.type, 'failed');
  assert.equal(state.requests.length, 0);
  assert.equal(state.closed, 1);
});

for (const step of ['authorize', 'callback']) {
  test(`12ZX stops pending login on ${step} cancellation and discards late results`, async () => {
    const controller = new AbortController();
    const callback = new AbortController();
    let complete;
    const { state, authorize } = await loginFixture({
      capture: () => new Promise(resolve => { complete = resolve; }),
    });
    const started = await authorize(undefined, { signal: controller.signal });
    const finish = () => started.callback(undefined, { signal: callback.signal });
    const pending = step === 'callback' ? finish() : null;
    (step === 'callback' ? callback : controller).abort();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(state.closed, 1);
    assert.equal(state.captureSignal.aborted, true);
    complete({ accessToken: ACCESS, refreshToken: REFRESH });
    const result = await (pending ?? finish());
    assert.equal(result.type, 'failed');
    assert.equal(state.requests.length, 0);
    assert.equal(state.closed, 1);
  });
}

test('12ZX propagates callback cancellation to profile checks and rejects a late success', async () => {
  const callback = new AbortController();
  let requestSignal;
  const { authorize, state } = await loginFixture({
    async fetchImpl(request) {
      requestSignal = request.signal;
      callback.abort();
      return json({ success: true, data: { id: 77 } });
    },
  });
  const started = await authorize();
  const result = await started.callback(undefined, { signal: callback.signal });
  assert.equal(requestSignal.aborted, true);
  assert.equal(result.type, 'failed');
  assert.equal(state.closed, 1);
});

test('12ZX refuses a browser identity that differs from the account profile', async () => {
  const { state, authorize } = await loginFixture({
    capture: () => ({ accessToken: ACCESS, refreshToken: REFRESH, user: { id: 88 } }),
  });
  const started = await authorize();
  const result = await started.callback();
  assert.equal(result.type, 'failed');
  assert.match(result.error, /其他账号/);
  assert.deepEqual(state.requests.map(request => request.path), ['/api/user/self']);
  assert.equal(state.closed, 1);
});

test('12ZX already-checked accounts never submit another check-in', async () => {
  const f = fixture({ checked: true });
  const plugin = await f.plugin;
  const result = await plugin.auth.checkin(async () => f.auth);

  assert.equal(result.outcome, 'done');
  assert.equal(f.state.posts, 0);
  assert.equal(f.state.requests.filter(request => request.path === '/api/user/checkin').length, 1);
});

test('12ZX remembers a website-confirmed check-in after signing into the same account again', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'magpie-12zx-confirmed-'));
  const first = fixture({ directory, checked: true });
  const plugin = await first.plugin;
  assert.equal((await plugin.auth.checkin(async () => first.auth)).outcome, 'done');
  assert.equal(first.state.posts, 0);

  const relogin = fixture({ directory, checked: false });
  const restarted = await relogin.plugin;
  const result = await restarted.auth.checkin(async () => relogin.auth);
  assert.equal(result.outcome, 'failed');
  assert.match(result.message, /不会再次提交/);
  assert.equal(relogin.state.posts, 0);
});

test('12ZX checks in with a valid access-only login while its token is active', async () => {
  const f = fixture({
    latestAuth: {
      type: 'oauth',
      access: ACCESS,
      refresh: '',
      expires: Date.now() + 5 * 60_000,
      accountId: '77',
      metadata: { externalId: '77', identityLabel: 'user' },
    },
  });
  const plugin = await f.plugin;
  const result = await plugin.auth.checkin(async () => f.state.latestAuth);

  assert.equal(result.outcome, 'claimed');
  assert.equal(f.state.posts, 1);
  assert.equal(f.state.requests.some(request => request.path === '/api/user/auth/refresh'), false);
  assert.equal(f.state.requests.filter(request => request.path !== '/api/status')
    .every(request => request.headers.authorization === ACCESS), true);
});

test('12ZX checks in with an opaque access-only token when its expiry is unknown', async () => {
  const f = fixture({ latestAuth: {
    type: 'oauth', access: ACCESS, refresh: '', expires: 0, accountId: '77',
    metadata: { externalId: '77', identityLabel: 'user' },
  } });
  const plugin = await f.plugin;
  const result = await plugin.auth.checkin(async () => f.state.latestAuth);

  assert.equal(result.outcome, 'claimed');
  assert.equal(f.state.posts, 1);
  assert.equal(f.state.requests.some(request => request.path === '/api/user/auth/refresh'), false);
});

test('12ZX stops an access-only check-in when the site rejects its token', async () => {
  const f = fixture({ selfStatus: 401, latestAuth: {
    type: 'oauth', access: ACCESS, refresh: '', expires: 0, accountId: '77',
    metadata: { externalId: '77' },
  } });
  const plugin = await f.plugin;

  await assert.rejects(
    plugin.auth.checkin(async () => f.state.latestAuth),
    error => error?.signIn === 'expired' && error?.code === 'needs_login',
  );
  assert.equal(f.state.posts, 0);
  assert.deepEqual(f.state.requests.map(request => request.path), ['/api/user/self']);
});

test('12ZX requires a new login when an access-only token expires', async () => {
  const f = fixture({
    latestAuth: {
      type: 'oauth',
      access: ACCESS,
      refresh: '',
      expires: Date.now() - 1,
      accountId: '77',
      metadata: { externalId: '77' },
    },
  });
  const plugin = await f.plugin;

  await assert.rejects(
    plugin.auth.checkin(async () => f.state.latestAuth),
    error => error?.signIn === 'expired' && error?.code === 'needs_login',
  );
  await assert.rejects(
    plugin.auth.refresh(f.state.latestAuth),
    error => error?.signIn === 'expired' && error?.code === 'needs_login',
  );
  assert.equal(f.state.posts, 0);
  assert.equal(f.state.requests.length, 0);
});

test('12ZX respects the per-account check-in enabled flag', async () => {
  const f = fixture({ enabled: false });
  const plugin = await f.plugin;
  const result = await plugin.auth.checkin(async () => f.auth);

  assert.equal(result.outcome, 'inactive');
  assert.equal(f.state.posts, 0);
});

test('12ZX does not let a same-day record override the site status flag', async () => {
  const f = fixture({ sameDayRecord: true });
  const plugin = await f.plugin;
  const result = await plugin.auth.checkin(async () => f.auth);

  assert.equal(result.outcome, 'failed');
  assert.match(result.message, /不一致|核对/);
  assert.equal(f.state.posts, 0);
});

test('12ZX does not report done when its local day marker conflicts with the site status', async () => {
  const f = fixture();
  f.state.latestAuth = {
    ...f.auth,
    metadata: { ...f.auth.metadata, lastCheckinDate: today() },
  };
  const plugin = await f.plugin;
  const result = await plugin.auth.checkin(async () => f.auth);

  assert.equal(result.outcome, 'failed');
  assert.match(result.message, /网站尚未确认|核对/);
  assert.equal(f.state.posts, 0);
});

test('12ZX submits once, confirms the reward, and saves the Beijing day', async () => {
  const f = fixture();
  const plugin = await f.plugin;
  const result = await plugin.auth.checkin(async () => f.auth);

  assert.equal(result.outcome, 'claimed');
  assert.equal(result.credit, undefined);
  assert.match(result.message, /签到已确认/);
  assert.equal(f.state.posts, 1);
  assert.equal(f.state.saved[0].metadata.pendingCheckinDate, today());
  assert.equal(f.state.saved.at(-1).metadata.lastCheckinDate, today());
  assert.equal(f.state.saved.at(-1).metadata.pendingCheckinDate, null);
  assert.deepEqual(f.state.requests.map(request => `${request.method} ${request.path}`), [
    'GET /api/user/self',
    'GET /api/status',
    'GET /api/user/checkin',
    'POST /api/user/checkin',
    'GET /api/user/checkin',
  ]);
  for (const request of f.state.requests) {
    assert.equal(request.headers.origin, ORIGIN);
    assert.match(request.headers['user-agent'], /^codex_cli_rs\//);
    assert.equal(request.headers.originator, 'codex_cli_rs');
    assert.equal(request.headers['x-codex-window-id'], request.headers['session-id']);
  }
  assert.equal(f.state.requests.find(request => request.method === 'POST').headers.authorization, ACCESS);
});

test('12ZX keeps an uncertain submission pending and does not send it twice', async () => {
  const f = fixture({ postMode: 'drop' });
  const plugin = await f.plugin;
  const first = await plugin.auth.checkin(async () => f.auth);
  const second = await plugin.auth.checkin(async () => f.auth);

  assert.equal(first.outcome, 'failed');
  assert.match(first.message, /不会重复|结果待确认/);
  assert.equal(second.outcome, 'failed');
  assert.equal(f.state.posts, 1);
  assert.equal(f.state.latestAuth.metadata.pendingCheckinDate, today());
});

test('12ZX keeps an uncertain submission blocked after signing into the same account again', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'magpie-12zx-checkin-'));
  const first = fixture({ directory, postMode: 'drop' });
  const plugin = await first.plugin;
  assert.equal((await plugin.auth.checkin(async () => first.auth)).outcome, 'failed');
  assert.equal(first.state.posts, 1);

  // A fresh login replaces auth metadata, and a restarted host creates a new plugin.
  const relogin = fixture({ directory });
  const restarted = await relogin.plugin;
  const result = await restarted.auth.checkin(async () => relogin.auth);
  assert.equal(result.outcome, 'failed');
  assert.match(result.message, /不会再次提交/);
  assert.equal(relogin.state.posts, 0);

  relogin.state.checked = true;
  assert.equal((await restarted.auth.checkin(async () => relogin.auth)).outcome, 'done');
  assert.equal(relogin.state.posts, 0);
});

test('12ZX can retry if its durable check-in record cannot be created before submission', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'magpie-12zx-unwritable-'));
  const directory = join(parent, 'not-a-directory');
  await writeFile(directory, 'fixture');
  const f = fixture({ directory });
  const plugin = await f.plugin;
  const result = await plugin.auth.checkin(async () => f.auth);

  assert.equal(result.outcome, 'failed');
  assert.match(result.message, /无法读取.*记录|无法保存.*记录/);
  assert.equal(f.state.posts, 0);
  await rm(directory);
  await mkdir(directory);
  assert.equal((await plugin.auth.checkin(async () => f.auth)).outcome, 'claimed');
  assert.equal(f.state.posts, 1);
});

test('12ZX reserves at most one check-in across concurrent plugin instances', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'magpie-12zx-race-'));
  const first = fixture({ directory });
  const second = fixture({ directory });
  const [pluginA, pluginB] = await Promise.all([first.plugin, second.plugin]);
  const results = await Promise.all([
    pluginA.auth.checkin(async () => first.auth),
    pluginB.auth.checkin(async () => second.auth),
  ]);

  assert.equal(first.state.posts + second.state.posts, 1);
  assert.deepEqual(results.map(result => result.outcome).sort(), ['claimed', 'failed']);
});

test('12ZX does not submit across midnight while saving the pending day', async t => {
  let timestamp = Date.parse('2026-12-14T15:59:59Z');
  t.mock.method(Date, 'now', () => timestamp);
  const f = fixture();
  const originalSet = f.authClient.set;
  t.mock.method(f.authClient, 'set', async request => {
    await originalSet(request);
    if (request.body.metadata.pendingCheckinDate === '2026-12-14') timestamp += 2000;
  });
  const plugin = await f.plugin;
  const result = await plugin.auth.checkin(async () => f.auth);

  assert.equal(result.outcome, 'failed');
  assert.match(result.message, /日期.*变化.*尚未提交/);
  assert.equal(f.state.posts, 0);
  assert.equal(f.state.latestAuth.metadata.pendingCheckinDate, '2026-12-14');

  const nextDay = await plugin.auth.checkin(async () => f.auth);
  assert.equal(nextDay.outcome, 'claimed');
  assert.equal(f.state.posts, 1);
  assert.equal(f.state.latestAuth.metadata.lastCheckinDate, '2026-12-15');
});

test('12ZX rereads the site status if its check-in query crosses midnight', async t => {
  let timestamp = Date.parse('2026-12-14T15:59:59Z');
  t.mock.method(Date, 'now', () => timestamp);
  const f = fixture({ advanceOnCheckinGet: () => { timestamp += 1000; } });
  const plugin = await f.plugin;
  const result = await plugin.auth.checkin(async () => f.auth);

  assert.equal(result.outcome, 'failed');
  assert.match(result.message, /读取期间发生变化/);
  assert.equal(f.state.posts, 0);
});

test('12ZX captcha result asks for a manual website check-in', async () => {
  const f = fixture({ postMode: 'captcha' });
  const plugin = await f.plugin;
  const result = await plugin.auth.checkin(async () => f.auth);
  const retry = await plugin.auth.checkin(async () => f.auth);

  assert.equal(result.outcome, 'captcha');
  assert.match(result.message, /官网.*安全验证并手动签到/);
  assert.match(result.message, /本日不会重复提交/);
  assert.equal(retry.outcome, 'failed');
  assert.match(retry.message, /不会再次提交|不会再次/);
  assert.equal(f.state.posts, 1);
  f.state.checked = true;
  const manualCheckin = await plugin.auth.checkin(async () => f.auth);
  assert.equal(manualCheckin.outcome, 'done');
  assert.equal(f.state.latestAuth.metadata.pendingCheckinDate, null);
});

test('12ZX refuses to check in if the locked account changed', async () => {
  const f = fixture({ latestAuth: {
    type: 'oauth', access: ACCESS, refresh: REFRESH, expires: Date.now() + 300_000,
    accountId: '88', metadata: { externalId: '88' },
  } });
  const plugin = await f.plugin;
  const result = await plugin.auth.checkin(async () => f.auth);

  assert.equal(result.outcome, 'failed');
  assert.match(result.message, /账号.*变化|其他账号/);
  assert.equal(f.state.requests.length, 0);
  assert.equal(f.state.posts, 0);
});

test('12ZX refresh rotates the access token and cookie without changing the account', async () => {
  const f = fixture();
  const expired = { ...f.auth, expires: Date.now() - 1 };
  const plugin = await f.plugin;
  const renewed = await plugin.auth.refresh(expired);

  assert.equal(renewed.access, RENEWED_ACCESS);
  assert.equal(renewed.refresh, NEXT_REFRESH);
  assert.equal(renewed.accountId, '77');
  assert.ok(renewed.expires > Date.now());
  assert.equal(f.state.requests[0].path, '/api/user/auth/refresh');
  assert.equal(f.state.requests[1].path, '/api/user/self');
  assert.equal(f.state.requests[0].headers.cookie, `new_api_refresh=${REFRESH}`);
  assert.equal(f.state.requests[0].headers.authorization, undefined);
  assert.ok(renewed.expires < Date.now() + 16 * 60_000,
    'access-token expiry must not reuse the longer session expiry');
});

test('12ZX does not hide an expired session when profile verification fails', async () => {
  const f = fixture({ selfStatus: 401 });
  const plugin = await f.plugin;
  await assert.rejects(
    plugin.auth.refresh({ ...f.auth, expires: Date.now() - 1 }),
    error => error?.signIn === 'expired' && error?.code === 'needs_login',
  );
});
