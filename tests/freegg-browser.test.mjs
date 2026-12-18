import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const directory = process.env.MAGPIE_PLUGIN_UNDER_TEST ?? fileURLToPath(new URL('../', import.meta.url));
const { captureFreeggSession, openFreeggGithubLogin, startFreeggGithubOAuth } =
  await import(pathToFileURL(join(directory, 'browser.mjs')).href);

const ORIGIN = 'https://freegg.app';
const SID = 'fixture-session';
const target = { webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/fixture' };

function authData(version = 'current') {
  return {
    access_token: 'access-' + version,
    access_expires_at: Math.floor(Date.now() / 1000) + 900,
    session: { sid: SID, expires_at: Math.floor(Date.now() / 1000) + 30 * 86400 },
    user: { id: 51, username: 'freegg-fixture' },
    version,
  };
}

function browserFixture(t, { cookie = SID + '.current' } = {}) {
  const controller = new AbortController();
  const commands = [];
  const bodies = new Map();
  const bodyDelays = new Map();
  let socket;
  let active = true;
  let resolveReady;
  const ready = new Promise(resolve => { resolveReady = resolve; });
  const fixture = {
    commands, ready, controller, cookie, bodyDelays,
    session: { port: 9222, origin: ORIGIN, isActive: () => active },
    get closed() { return socket?.closed ?? 0; },
    onCookies: null,
    emit(method, params) { socket.onmessage?.({ data: JSON.stringify({ method, params }) }); },
    begin(id, path = '/api/user/auth/refresh', origin = ORIGIN) {
      fixture.emit('Network.requestWillBeSent', { requestId: id, request: { url: origin + path } });
    },
    complete(id, data, { cookie = SID + '.' + data.version, path = '/api/user/auth/refresh', origin = ORIGIN,
      extraFirst = false, base64 = false, status = 200, header = true } = {}) {
      const headers = { 'set-cookie': 'new_api_refresh=' + cookie + '; Path=/api/user/auth; HttpOnly' };
      bodies.set(id, { body: JSON.stringify({ success: true, data }), base64 });
      if (extraFirst && header) fixture.emit('Network.responseReceivedExtraInfo', { requestId: id, headers });
      fixture.emit('Network.responseReceived', { requestId: id, response: { url: origin + path, status, headers: {} } });
      if (!extraFirst && header) fixture.emit('Network.responseReceivedExtraInfo', { requestId: id, headers });
      fixture.emit('Network.loadingFinished', { requestId: id });
    },
    async capture(options = {}) {
      return captureFreeggSession(fixture.session, {
        timeoutMs: 350, pollMs: 2, settleMs: 4,
        WebSocketImpl: Socket, cdpTargetImpl: async () => target,
        signal: controller.signal,
        ...options,
        onReady() { resolveReady(); options.onReady?.(); },
      });
    },
  };
  class Socket {
    constructor() { socket = this; this.closed = 0; setTimeout(() => this.onopen?.(), 0); }
    send(text) {
      const command = JSON.parse(text);
      commands.push(command);
      let result;
      let delay = 0;
      if (command.method === 'Network.enable') result = {};
      else if (command.method === 'Network.getResponseBody') {
        const response = bodies.get(command.params.requestId);
        result = { body: response.base64 ? Buffer.from(response.body).toString('base64') : response.body,
          base64Encoded: response.base64 };
        delay = bodyDelays.get(command.params.requestId) ?? 0;
      } else if (command.method === 'Network.getCookies') {
        assert.deepEqual(command.params.urls, [ORIGIN + '/api/user/auth/refresh']);
        result = { cookies: fixture.cookie ? [{ name: 'new_api_refresh', value: fixture.cookie }] : [] };
        fixture.onCookies?.();
      } else {
        assert.fail('Unexpected CDP method: ' + command.method);
      }
      setTimeout(() => this.onmessage?.({ data: JSON.stringify({ id: command.id, result }) }), delay);
    }
    close() { this.closed++; }
  }
  fixture.session.close = async () => { active = false; };
  t.after(() => controller.abort());
  return fixture;
}

test('captureFreeggSession passively captures a paired OAuth response without injecting refresh requests', async t => {
  const f = browserFixture(t);
  const capture = f.capture();
  await f.ready;
  const data = authData();
  f.begin('oauth', '/api/oauth/github');
  f.complete('oauth', data, { path: '/api/oauth/github', base64: true });
  const found = await capture;
  assert.equal(found.access, data.access_token);
  assert.equal(found.refresh, SID + '.current');
  assert.equal(found.expires, data.access_expires_at * 1000);
  assert.deepEqual(found.user, data.user);
  assert.deepEqual([...new Set(f.commands.map(command => command.method))].sort(),
    ['Network.enable', 'Network.getCookies', 'Network.getResponseBody']);
  assert.equal(f.closed, 1);
});

test('captureFreeggSession uses the short access TTL, not the 30-day session expiry', async t => {
  const f = browserFixture(t);
  const start = Date.now();
  const capture = f.capture();
  await f.ready;
  const data = authData();
  delete data.access_expires_at;
  f.begin('oauth');
  f.complete('oauth', data);
  const found = await capture;
  assert.ok(found.expires >= start + 15 * 60_000);
  assert.ok(found.expires <= Date.now() + 15 * 60_000);
  assert.ok(found.expires < data.session.expires_at * 1000);
});

test('captureFreeggSession never saves an unrelated old cookie over the current browser session', async t => {
  const f = browserFixture(t);
  const capture = f.capture();
  await f.ready;
  f.begin('current');
  f.complete('current', authData());
  f.emit('Network.responseReceivedExtraInfo', { requestId: 'old-oauth-response', headers: {
    'set-cookie': 'new_api_refresh=' + SID + '.stale; Path=/api/user/auth; HttpOnly',
  } });
  const found = await capture;
  assert.equal(found.refresh, SID + '.current');
});

test('captureFreeggSession keeps the newest response when older body and cookie events arrive late', async t => {
  const f = browserFixture(t, { cookie: SID + '.newer' });
  f.bodyDelays.set('older', 25);
  const capture = f.capture();
  await f.ready;
  f.begin('older', '/api/oauth/github');
  f.complete('older', authData('older'), { path: '/api/oauth/github' });
  f.begin('newer');
  f.complete('newer', authData('newer'), { extraFirst: true });
  f.emit('Network.responseReceivedExtraInfo', { requestId: 'older', headers: {
    'set-cookie': 'new_api_refresh=' + SID + '.older; Path=/api/user/auth; HttpOnly',
  } });
  const found = await capture;
  assert.equal(found.refresh, SID + '.newer');
  assert.equal(found.access, 'access-newer');
});

test('captureFreeggSession waits for an in-flight page refresh instead of saving the OAuth cookie', async t => {
  const f = browserFixture(t);
  const capture = f.capture();
  await f.ready;
  f.begin('oauth', '/api/oauth/github');
  f.complete('oauth', authData(), { path: '/api/oauth/github' });
  f.begin('page-refresh');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(f.commands.some(command => command.method === 'Network.getCookies'), false);
  f.cookie = SID + '.newer';
  f.complete('page-refresh', authData('newer'));
  const found = await capture;
  assert.equal(found.refresh, SID + '.newer');
  assert.equal(found.access, 'access-newer');
});

test('captureFreeggSession discards a cookie lookup overtaken by another page refresh', async t => {
  const f = browserFixture(t);
  const capture = f.capture();
  await f.ready;
  f.begin('oauth');
  f.complete('oauth', authData());
  let changed = false;
  f.onCookies = () => {
    if (changed) return;
    changed = true;
    f.cookie = SID + '.newer';
    f.begin('newer');
    f.complete('newer', authData('newer'));
  };
  const found = await capture;
  assert.equal(found.refresh, SID + '.newer');
  assert.equal(found.access, 'access-newer');
});

for (const [label, cookie, header] of [
  ['empty cookie jar', '', true],
  ['jar holding a newer unmatched cookie', SID + '.different', true],
  ['cookie belonging to another session', 'other-session.current', true],
  ['unpaired cookie event', SID + '.current', false],
]) {
  test('captureFreeggSession rejects ' + label + ' rather than returning a stale pair', async t => {
    const f = browserFixture(t, { cookie });
    const capture = f.capture({ timeoutMs: 100 });
    const failure = assert.rejects(capture, /未能配对/);
    await f.ready;
    f.begin('oauth');
    f.complete('oauth', authData(), { header });
    await failure;
    assert.equal(f.closed, 1);
  });
}

test('captureFreeggSession ignores foreign-domain auth responses and unrelated response bodies', async t => {
  const f = browserFixture(t);
  const capture = f.capture();
  await f.ready;
  f.begin('foreign', '/api/oauth/github', 'https://github.com');
  f.complete('foreign', authData('foreign'), { path: '/api/oauth/github', origin: 'https://github.com' });
  f.begin('profile', '/api/user/self');
  f.complete('profile', authData('profile'), { path: '/api/user/self' });
  f.begin('real');
  f.complete('real', authData());
  await capture;
  assert.deepEqual(f.commands.filter(command => command.method === 'Network.getResponseBody')
    .map(command => command.params.requestId), ['real']);
});

test('captureFreeggSession cancels and ignores late browser events', async t => {
  const f = browserFixture(t);
  const capture = f.capture();
  const failure = assert.rejects(capture, { name: 'AbortError' });
  await f.ready;
  f.controller.abort();
  await failure;
  const count = f.commands.length;
  f.begin('late');
  f.complete('late', authData());
  assert.equal(f.commands.length, count);
  assert.equal(f.closed, 1);
});

test('captureFreeggSession times out clearly without a login and closes its listener', async t => {
  const f = browserFixture(t);
  await assert.rejects(f.capture({ timeoutMs: 35 }), /登录超时/);
  assert.equal(f.closed, 1);
});

test('captureFreeggSession waits for the browser cookie jar to finish updating', async t => {
  const f = browserFixture(t, { cookie: SID + '.older' });
  let reads = 0;
  f.onCookies = () => { if (++reads === 2) f.cookie = SID + '.current'; };
  const capture = f.capture();
  await f.ready;
  f.begin('oauth');
  f.complete('oauth', authData());
  assert.equal((await capture).refresh, SID + '.current');
  assert.ok(reads >= 3);
});

test('captureFreeggSession does not save an earlier cookie after a page refresh loses its response', async t => {
  const f = browserFixture(t);
  const capture = f.capture({ timeoutMs: 100 });
  const failure = assert.rejects(capture, /登录超时/);
  await f.ready;
  f.begin('oauth');
  f.complete('oauth', authData());
  f.begin('lost-refresh');
  f.emit('Network.loadingFailed', { requestId: 'lost-refresh' });
  await failure;
  assert.equal(f.commands.some(command => command.method === 'Network.getCookies'), false);
});

test('captureFreeggSession refuses an expired access token', async t => {
  const f = browserFixture(t);
  const capture = f.capture({ timeoutMs: 80 });
  const failure = assert.rejects(capture, /登录超时/);
  await f.ready;
  f.begin('expired');
  f.complete('expired', { ...authData(), access_expires_at: Math.floor(Date.now() / 1000) - 1 });
  await failure;
  assert.equal(f.commands.some(command => command.method === 'Network.getCookies'), false);
});

test('captureFreeggSession stops when the browser window is closed', async t => {
  const f = browserFixture(t);
  const capture = f.capture();
  const failure = assert.rejects(capture, /浏览器已关闭/);
  await f.ready;
  await f.session.close();
  await failure;
  assert.equal(f.closed, 1);
});

test('openFreeggGithubLogin listens before navigating and closes even before the host callback', async t => {
  const f = browserFixture(t);
  let closeCount = 0;
  const close = f.session.close;
  let resolveClosed;
  const closed = new Promise(resolve => { resolveClosed = resolve; });
  f.session.close = async () => { closeCount++; await close(); resolveClosed(); };
  const login = await openFreeggGithubLogin({ origin: ORIGIN }, {
    openBrowserImpl: async () => f.session,
    captureSessionImpl: (_session, options) => f.capture(options),
    startOAuthImpl: async () => {
      assert.equal(f.commands[0]?.method, 'Network.enable');
      f.begin('oauth', '/api/oauth/github');
      f.complete('oauth', authData(), { path: '/api/oauth/github' });
    },
  });
  assert.equal(login.opened, true);
  await closed;
  assert.equal(closeCount, 1);
  const result = await login.callback();
  assert.equal(result.type, 'success');
  assert.equal(result.refresh, SID + '.current');
  assert.equal(result.accountId, '51');
  assert.equal(closeCount, 1);
});

test('openFreeggGithubLogin allows manual OAuth when automatic navigation fails', async t => {
  const f = browserFixture(t);
  const login = await openFreeggGithubLogin({ origin: ORIGIN }, {
    openBrowserImpl: async () => f.session,
    captureSessionImpl: (_session, options) => f.capture(options),
    startOAuthImpl: async () => { throw new Error('state unavailable'); },
  });
  assert.match(login.instructions, /手动点击/);
  f.begin('manual', '/api/oauth/github');
  f.complete('manual', authData(), { path: '/api/oauth/github' });
  assert.equal((await login.callback()).type, 'success');
});

test('openFreeggGithubLogin cancels the capture and closes the window when the callback is cancelled', async t => {
  const f = browserFixture(t);
  let closeCount = 0;
  f.session.close = async () => { closeCount++; };
  const login = await openFreeggGithubLogin({ origin: ORIGIN }, {
    openBrowserImpl: async () => f.session,
    captureSessionImpl: (_session, options) => f.capture(options),
    startOAuthImpl: async () => {},
  });
  const controller = new AbortController();
  controller.abort();
  const result = await login.callback(undefined, { signal: controller.signal });
  assert.equal(result.type, 'failed');
  assert.match(result.error, /取消/);
  assert.equal(closeCount, 1);
});

test('openFreeggGithubLogin skips navigation when login has already completed', async () => {
  let closed = 0;
  let navigated = 0;
  const found = { access: 'fixture-access', refresh: SID + '.current', expires: Date.now() + 900_000, user: { id: 51 } };
  const login = await openFreeggGithubLogin({ origin: ORIGIN }, {
    openBrowserImpl: async () => ({ close: async () => { closed++; } }),
    captureSessionImpl: async () => found,
    startOAuthImpl: async () => { navigated++; },
  });
  assert.equal((await login.callback()).type, 'success');
  assert.equal(navigated, 0);
  assert.equal(closed, 1);
});

test('openFreeggGithubLogin reports listener setup failure and closes without a callback', async () => {
  let closed = 0;
  const result = await openFreeggGithubLogin({ origin: ORIGIN }, {
    openBrowserImpl: async () => ({ close: async () => { closed++; } }),
    captureSessionImpl: async () => { throw new Error('listener unavailable'); },
    startOAuthImpl: async () => assert.fail('Must not navigate without a listener'),
  });
  assert.equal(result.type, 'failed');
  assert.match(result.error, /listener unavailable/);
  assert.equal(closed, 1);
});

test('openFreeggGithubLogin completes a manual login while automatic navigation is still pending', async t => {
  const f = browserFixture(t);
  let resolveNavigating;
  const navigating = new Promise(resolve => { resolveNavigating = resolve; });
  let navigationCancelled = false;
  const pending = openFreeggGithubLogin({ origin: ORIGIN }, {
    openBrowserImpl: async () => f.session,
    captureSessionImpl: (_session, options) => f.capture(options),
    startOAuthImpl: (_session, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => { navigationCancelled = true; reject(signal.reason); }, { once: true });
      resolveNavigating();
    }),
  });
  await navigating;
  f.begin('manual', '/api/oauth/github');
  f.complete('manual', authData(), { path: '/api/oauth/github' });
  const login = await pending;
  assert.equal((await login.callback()).type, 'success');
  assert.equal(navigationCancelled, true);
  assert.equal(f.closed, 1);
});

test('openFreeggGithubLogin cleans up on authorize cancellation even if no callback is requested', async t => {
  const f = browserFixture(t);
  const controller = new AbortController();
  let closeCount = 0;
  f.session.close = async () => { closeCount++; };
  const login = await openFreeggGithubLogin({ origin: ORIGIN }, {
    signal: controller.signal,
    openBrowserImpl: async () => f.session,
    captureSessionImpl: (_session, options) => f.capture(options),
    startOAuthImpl: async () => {},
  });
  controller.abort();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(closeCount, 1);
  assert.equal((await login.callback()).type, 'failed');
  assert.equal(closeCount, 1);
});

class FakeWebSocket {
  static sent = [];
  static replies = {};
  constructor() { setTimeout(() => this.onopen?.(), 0); }
  send(text) {
    const message = JSON.parse(text);
    FakeWebSocket.sent.push(message);
    const reply = FakeWebSocket.replies[message.method]?.(message);
    if (reply) setTimeout(() => this.onmessage?.({ data: JSON.stringify({ id: message.id, ...reply }) }), 0);
  }
  close() {}
}
const fakeTarget = async () => target;

test('startFreeggGithubOAuth drives state request and Page.navigate over CDP', async () => {
  const stateReply = { status: 200, body: JSON.stringify({ success: true, data: { flow_token: 'flow-1' } }) };
  FakeWebSocket.sent = [];
  FakeWebSocket.replies = {
    'Runtime.evaluate': message => {
      const expression = String(message.params?.expression ?? '');
      const value = expression.includes('readyState') ? true : expression.includes('/api/oauth/state') ? stateReply : 'client-123';
      return { result: { result: { value } } };
    },
    'Page.navigate': () => ({ result: { frameId: 'fixture' } }),
  };
  const url = await startFreeggGithubOAuth({ port: 9222, origin: ORIGIN }, {
    pollMs: 1, WebSocketImpl: FakeWebSocket, cdpTargetImpl: fakeTarget,
  });
  assert.equal(url, 'https://github.com/login/oauth/authorize?client_id=client-123&state=flow-1&scope=user%3Aemail');
  assert.ok(FakeWebSocket.sent.some(command => command.method === 'Page.navigate' && command.params.url === url));
});

test('startFreeggGithubOAuth surfaces the site error instead of waiting', async () => {
  FakeWebSocket.replies = {
    'Runtime.evaluate': message => {
      const value = String(message.params?.expression).includes('readyState') ? true
        : { status: 403, body: JSON.stringify({ success: false, message: 'State parameter is empty or mismatched' }) };
      return { result: { result: { value } } };
    },
  };
  await assert.rejects(startFreeggGithubOAuth({ port: 9222, origin: ORIGIN }, {
    pollMs: 1, WebSocketImpl: FakeWebSocket, cdpTargetImpl: fakeTarget,
  }), /State parameter/);
});
