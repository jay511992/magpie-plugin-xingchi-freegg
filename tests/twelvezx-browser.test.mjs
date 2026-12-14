import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureTwelveZXSession } from '../browser.mjs';

const ACCESS_TOKEN = 'fixture-access-token';
const REFRESH_COOKIE = 'fake-refresh-cookie';

class FakeWebSocket {
  static instances = [];
  static sent = [];
  static body = '';
  static cookieResults = [];
  static cookieCalls = 0;
  static storageEntries = [];
  static storageResults = [];
  static storageCalls = 0;
  static closeCalls = 0;

  constructor(url) {
    this.url = url;
    FakeWebSocket.instances.push(this);
    setTimeout(() => this.onopen?.(), 0);
  }

  send(text) {
    const message = JSON.parse(text);
    FakeWebSocket.sent.push(message);
    if (message.method === 'Network.enable' || message.method === 'DOMStorage.enable') {
      setTimeout(() => this.emit({ id: message.id, result: {} }), 0);
    } else if (message.method === 'DOMStorage.getDOMStorageItems') {
      FakeWebSocket.storageCalls++;
      const entries = FakeWebSocket.storageResults.shift() ?? FakeWebSocket.storageEntries;
      setTimeout(() => this.emit({ id: message.id, result: { entries } }), 0);
    } else if (message.method === 'Network.getResponseBody') {
      setTimeout(() => this.emit({
        id: message.id,
        result: { body: Buffer.from(FakeWebSocket.body).toString('base64'), base64Encoded: true },
      }), 0);
    } else if (message.method === 'Network.getCookies') {
      FakeWebSocket.cookieCalls++;
      const cookies = FakeWebSocket.cookieResults.shift() ?? [];
      setTimeout(() => this.emit({ id: message.id, result: { cookies } }), 0);
    }
  }

  emit(message) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  close() {
    FakeWebSocket.closeCalls++;
    this.onclose?.();
  }
}

async function waitFor(predicate, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  assert.fail('timed out waiting for the CDP Network listener');
}

test('12ZX captures the normal login response and refresh cookie without page evaluation', async () => {
  FakeWebSocket.instances.length = 0;
  FakeWebSocket.sent.length = 0;
  FakeWebSocket.body = JSON.stringify({
    success: true,
    data: { access_token: ACCESS_TOKEN },
  });
  FakeWebSocket.cookieResults = [];
  FakeWebSocket.cookieCalls = 0;
  FakeWebSocket.storageEntries = [];
  FakeWebSocket.storageResults = [];
  FakeWebSocket.storageCalls = 0;
  FakeWebSocket.closeCalls = 0;
  const capture = captureTwelveZXSession({ port: 9222, isActive: () => true }, {
    origin: 'https://api.12zx.net',
    timeoutMs: 1000,
    WebSocketImpl: FakeWebSocket,
    cdpTargetImpl: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/page/fixture' }),
  });
  await waitFor(() => FakeWebSocket.sent.some(message => message.method === 'Network.enable'));
  const socket = FakeWebSocket.instances[0];
  socket.emit({
    method: 'Network.responseReceived',
    params: {
      requestId: 'unrelated-origin',
      response: {
        url: 'https://other.example/api/user/login', status: 200,
        headers: { 'set-cookie': `new_api_refresh=${REFRESH_COOKIE}; Path=/api/user/auth; HttpOnly; Secure` },
      },
    },
  });
  socket.emit({
    method: 'Network.responseReceived',
    params: {
      requestId: 'bad-login',
      response: { url: 'https://api.12zx.net/api/user/login', status: 401, headers: {} },
    },
  });
  socket.emit({
    method: 'Network.responseReceived',
    params: {
      requestId: 'login',
      response: {
        url: 'https://api.12zx.net/api/user/login', status: 200,
        headers: { 'set-cookie': `new_api_refresh=${REFRESH_COOKIE}; Path=/api/user/auth; HttpOnly; Secure` },
      },
    },
  });
  socket.emit({ method: 'Network.loadingFinished', params: { requestId: 'login' } });

  const result = await capture;
  assert.equal(result.accessToken, ACCESS_TOKEN);
  assert.equal(result.refreshToken, REFRESH_COOKIE);
  assert.equal(result.user, undefined);
  assert.equal(result.expiresAt, undefined);
  assert.ok(FakeWebSocket.sent.some(message => message.method === 'Network.getResponseBody'));
  assert.ok(FakeWebSocket.sent.some(message => message.method === 'DOMStorage.enable'));
  assert.ok(FakeWebSocket.sent.every(message => !message.method.startsWith('Runtime.')));
});

test('12ZX recovers the signed-in token from storage populated after an immediate redirect', async () => {
  FakeWebSocket.instances.length = 0;
  FakeWebSocket.sent.length = 0;
  FakeWebSocket.cookieResults = [[{ name: 'new_api_refresh', value: REFRESH_COOKIE }]];
  FakeWebSocket.cookieCalls = 0;
  FakeWebSocket.storageEntries = [];
  FakeWebSocket.storageResults = [[], [['access_token', ACCESS_TOKEN]]];
  FakeWebSocket.storageCalls = 0;
  FakeWebSocket.closeCalls = 0;
  const capture = captureTwelveZXSession({ port: 9222, isActive: () => true }, {
    origin: 'https://api.12zx.net',
    timeoutMs: 1000,
    pollMs: 10,
    WebSocketImpl: FakeWebSocket,
    cdpTargetImpl: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/page/fixture' }),
  });
  const result = await capture;
  assert.equal(result.accessToken, ACCESS_TOKEN);
  assert.equal(result.refreshToken, REFRESH_COOKIE);
  assert.ok(FakeWebSocket.sent.some(message => message.method === 'DOMStorage.getDOMStorageItems'));
  assert.equal(FakeWebSocket.storageCalls, 2);
  assert.equal(FakeWebSocket.closeCalls, 1);
  assert.ok(FakeWebSocket.sent.every(message => !message.method.startsWith('Runtime.')));
});

test('12ZX keeps checking the cookie jar when the refresh cookie arrives after the login response', async () => {
  FakeWebSocket.instances.length = 0;
  FakeWebSocket.sent.length = 0;
  FakeWebSocket.body = JSON.stringify({ success: true, data: { access_token: ACCESS_TOKEN } });
  FakeWebSocket.cookieResults = [[], [{ name: 'new_api_refresh', value: REFRESH_COOKIE }]];
  FakeWebSocket.cookieCalls = 0;
  FakeWebSocket.storageEntries = [];
  FakeWebSocket.storageResults = [];
  FakeWebSocket.storageCalls = 0;
  FakeWebSocket.closeCalls = 0;
  const capture = captureTwelveZXSession({ port: 9222, isActive: () => true }, {
    origin: 'https://api.12zx.net',
    timeoutMs: 1000,
    pollMs: 10,
    WebSocketImpl: FakeWebSocket,
    cdpTargetImpl: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/page/fixture' }),
  });
  await waitFor(() => FakeWebSocket.sent.some(message => message.method === 'Network.enable'));
  const socket = FakeWebSocket.instances[0];
  socket.emit({
    method: 'Network.responseReceived',
    params: {
      requestId: 'login',
      response: { url: 'https://api.12zx.net/api/user/login', status: 200, headers: {} },
    },
  });
  socket.emit({ method: 'Network.loadingFinished', params: { requestId: 'login' } });

  const result = await capture;
  assert.equal(result.accessToken, ACCESS_TOKEN);
  assert.equal(result.refreshToken, REFRESH_COOKIE);
  assert.equal(FakeWebSocket.cookieCalls, 2);
  assert.ok(FakeWebSocket.sent.every(message => !message.method.startsWith('Runtime.')));
});

test('12ZX accepts the site access token when no refresh cookie is issued', async () => {
  FakeWebSocket.instances.length = 0;
  FakeWebSocket.sent.length = 0;
  FakeWebSocket.body = JSON.stringify({ success: true, data: { access_token: ACCESS_TOKEN } });
  FakeWebSocket.cookieResults = [];
  FakeWebSocket.cookieCalls = 0;
  FakeWebSocket.storageEntries = [];
  FakeWebSocket.storageResults = [];
  FakeWebSocket.storageCalls = 0;
  FakeWebSocket.closeCalls = 0;
  const capture = captureTwelveZXSession({ port: 9222, isActive: () => true }, {
    origin: 'https://api.12zx.net',
    timeoutMs: 1000,
    cookieGraceMs: 30,
    pollMs: 5,
    WebSocketImpl: FakeWebSocket,
    cdpTargetImpl: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/page/fixture' }),
  });
  await waitFor(() => FakeWebSocket.sent.some(message => message.method === 'Network.enable'));
  const socket = FakeWebSocket.instances[0];
  socket.emit({
    method: 'Network.responseReceived',
    params: {
      requestId: 'login',
      response: { url: 'https://api.12zx.net/api/user/login', status: 200, headers: {} },
    },
  });
  socket.emit({ method: 'Network.loadingFinished', params: { requestId: 'login' } });

  const result = await capture;
  assert.equal(result.accessToken, ACCESS_TOKEN);
  assert.equal(result.refreshToken, '');
  assert.equal(FakeWebSocket.closeCalls, 1);
  assert.ok(FakeWebSocket.sent.every(message => !message.method.startsWith('Runtime.')));
});

test('12ZX ignores stale storage results after the login identity has been confirmed', async () => {
  FakeWebSocket.instances.length = 0;
  FakeWebSocket.sent.length = 0;
  FakeWebSocket.cookieResults = [];
  FakeWebSocket.closeCalls = 0;
  const expiry = Date.now() + 60_000;
  FakeWebSocket.body = JSON.stringify({
    success: true, data: { access_token: ACCESS_TOKEN, user: { id: 77 }, access_expires_at: expiry },
  });
  class PendingStorage extends FakeWebSocket {
    send(text) {
      const command = JSON.parse(text);
      if (command.method === 'DOMStorage.getDOMStorageItems') this.pending = command.id;
      else super.send(text);
    }
  }
  const capture = captureTwelveZXSession({ port: 9222 }, {
    timeoutMs: 1000, cookieGraceMs: 30,
    WebSocketImpl: PendingStorage,
    cdpTargetImpl: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/page/fixture' }),
  });
  await waitFor(() => FakeWebSocket.instances[0]?.pending);
  const socket = FakeWebSocket.instances[0];
  socket.emit({
    method: 'Network.responseReceived',
    params: {
      requestId: 'login',
      response: { url: 'https://api.12zx.net/api/user/login', status: 200, headers: {} },
    },
  });
  socket.emit({ method: 'Network.loadingFinished', params: { requestId: 'login' } });
  await waitFor(() => FakeWebSocket.sent.some(message => message.method === 'Network.getCookies'));
  socket.emit({ id: socket.pending, result: { entries: [['access_token', 'stale-fixture']] } });
  const result = await capture;
  assert.deepEqual(result.user, { id: 77 });
  assert.equal(result.expiresAt, expiry);
  assert.equal(result.accessToken, ACCESS_TOKEN);
  assert.equal(FakeWebSocket.closeCalls, 1);
});

for (const ending of ['timeout', 'close', 'cancel']) {
  test(`12ZX preserves a captured login on ${ending}, except for explicit cancellation`, async () => {
    FakeWebSocket.instances.length = 0;
    FakeWebSocket.sent.length = 0;
    FakeWebSocket.body = JSON.stringify({ success: true, data: { access_token: ACCESS_TOKEN } });
    FakeWebSocket.cookieResults = [];
    FakeWebSocket.cookieCalls = 0;
    FakeWebSocket.storageEntries = [];
    FakeWebSocket.storageResults = [];
    FakeWebSocket.storageCalls = 0;
    FakeWebSocket.closeCalls = 0;
    const controller = new AbortController();
    const capture = captureTwelveZXSession({ port: 9222 }, {
      timeoutMs: 200, cookieGraceMs: 1000, signal: controller.signal,
      WebSocketImpl: FakeWebSocket,
      cdpTargetImpl: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/page/fixture' }),
    });
    await waitFor(() => FakeWebSocket.sent.some(message => message.method === 'Network.enable'));
    const socket = FakeWebSocket.instances[0];
    socket.emit({
      method: 'Network.responseReceived',
      params: {
        requestId: 'login',
        response: { url: 'https://api.12zx.net/api/user/login', status: 200, headers: {} },
      },
    });
    socket.emit({ method: 'Network.loadingFinished', params: { requestId: 'login' } });
    await waitFor(() => FakeWebSocket.sent.some(message => message.method === 'Network.getCookies'));
    if (ending === 'cancel') {
      controller.abort(new Error('sign-in cancelled'));
      await assert.rejects(capture, /cancelled/);
    } else {
      if (ending === 'close') socket.onclose();
      const result = await capture;
      assert.equal(result.accessToken, ACCESS_TOKEN);
      assert.equal(result.refreshToken, '');
    }
    assert.equal(FakeWebSocket.closeCalls, 1);
    assert.ok(FakeWebSocket.sent.every(message => !message.method.startsWith('Runtime.')));
  });
}

test('12ZX capture stops promptly when the Magpie sign-in is cancelled', async () => {
  FakeWebSocket.instances.length = 0;
  FakeWebSocket.sent.length = 0;
  FakeWebSocket.storageEntries = [];
  FakeWebSocket.storageResults = [];
  FakeWebSocket.storageCalls = 0;
  FakeWebSocket.closeCalls = 0;
  const controller = new AbortController();
  const capture = captureTwelveZXSession({ port: 9222, isActive: () => true }, {
    origin: 'https://api.12zx.net',
    timeoutMs: 1000,
    signal: controller.signal,
    WebSocketImpl: FakeWebSocket,
    cdpTargetImpl: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/page/fixture' }),
  });
  await waitFor(() => FakeWebSocket.sent.some(message => message.method === 'Network.enable'));
  controller.abort(new Error('sign-in cancelled'));
  await assert.rejects(capture, /cancelled/);
  assert.equal(FakeWebSocket.closeCalls, 1);
  const sentAtCancel = FakeWebSocket.sent.length;
  const socket = FakeWebSocket.instances[0];
  socket.emit({
    method: 'Network.responseReceived',
    params: {
      requestId: 'late',
      response: { url: 'https://api.12zx.net/api/user/login', status: 200, headers: {} },
    },
  });
  socket.emit({ method: 'Network.loadingFinished', params: { requestId: 'late' } });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(FakeWebSocket.sent.length, sentAtCancel);
});
