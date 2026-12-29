import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureJarvisAISession } from '../browser.mjs';

class FakeWebSocket {
  static instances = [];
  static sent = [];
  static body = '';
  static storageEntries = [];

  constructor(url) {
    this.url = url;
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    FakeWebSocket.instances.push(this);
    setTimeout(() => this.onopen?.(), 0);
  }

  send(text) {
    const message = JSON.parse(text);
    FakeWebSocket.sent.push(message);
    if (message.method === 'Network.enable') {
      setTimeout(() => this.emit({ id: message.id, result: {} }), 0);
    } else if (message.method === 'DOMStorage.enable') {
      setTimeout(() => this.emit({ id: message.id, result: {} }), 0);
    } else if (message.method === 'DOMStorage.getDOMStorageItems') {
      setTimeout(() => this.emit({
        id: message.id,
        result: { entries: FakeWebSocket.storageEntries },
      }), 0);
    } else if (message.method === 'Network.getResponseBody') {
      const body = Buffer.from(FakeWebSocket.body).toString('base64');
      setTimeout(() => this.emit({
        id: message.id,
        result: { body, base64Encoded: true },
      }), 0);
    }
  }

  emit(message) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  close() {
    this.onclose?.();
  }
}

async function waitFor(predicate, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  assert.fail('timed out waiting for the CDP network listener');
}

test('JarvisAI captures login tokens from network responses without evaluating page code', async () => {
  FakeWebSocket.instances.length = 0;
  FakeWebSocket.sent.length = 0;
  FakeWebSocket.storageEntries = [];
  FakeWebSocket.body = JSON.stringify({
    code: 0,
    data: {
      access_token: 'jarvis-access-fixture',
      refresh_token: 'jarvis-refresh-fixture',
      expires_in: 3600,
      user: { id: 77, email: 'fixture@example.invalid' },
    },
  });

  const capture = captureJarvisAISession({ port: 9222, isActive: () => true }, {
    origin: 'https://jarvisai.to',
    timeoutMs: 1000,
    pollMs: 1,
    WebSocketImpl: FakeWebSocket,
    cdpTargetImpl: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/page/fixture' }),
  });
  await waitFor(() => FakeWebSocket.sent.some(message => message.method === 'Network.enable'));
  const socket = FakeWebSocket.instances[0];

  socket.emit({
    method: 'Network.responseReceived',
    params: {
      requestId: 'unrelated',
      response: { url: 'https://attacker.invalid/api/v1/auth/login', status: 200 },
    },
  });
  socket.emit({
    method: 'Network.responseReceived',
    params: {
      requestId: 'failed-login',
      response: { url: 'https://jarvisai.to/api/v1/auth/login', status: 401 },
    },
  });
  socket.emit({
    method: 'Network.responseReceived',
    params: {
      requestId: 'login-2fa',
      response: { url: 'https://jarvisai.to/api/v1/auth/login/2fa', status: 200 },
    },
  });
  socket.emit({ method: 'Network.loadingFinished', params: { requestId: 'login-2fa' } });

  const result = await capture;
  assert.equal(result.accessToken, 'jarvis-access-fixture');
  assert.equal(result.refreshToken, 'jarvis-refresh-fixture');
  assert.equal(result.email, 'fixture@example.invalid');
  assert.equal(result.user.id, 77);
  assert.ok(result.expiresAt > Date.now());
  assert.deepEqual([...new Set(FakeWebSocket.sent.map(message => message.method))].sort(), [
    'DOMStorage.enable',
    'DOMStorage.getDOMStorageItems',
    'Network.enable',
    'Network.getResponseBody',
  ]);
  assert.equal(FakeWebSocket.sent.some(message => message.method === 'Runtime.evaluate'), false);
});

test('JarvisAI reuses a valid stored session from the default browser profile', async () => {
  FakeWebSocket.instances.length = 0;
  FakeWebSocket.sent.length = 0;
  FakeWebSocket.storageEntries = [
    ['auth_token', 'stored-access-fixture'],
    ['refresh_token', 'stored-refresh-fixture'],
    ['token_expires_at', String(Date.now() + 3600_000)],
    ['auth_user', JSON.stringify({ id: 88, email: 'stored@example.invalid' })],
  ];
  const capture = captureJarvisAISession({ port: 9222, isActive: () => true }, {
    origin: 'https://jarvisai.to',
    timeoutMs: 1000,
    pollMs: 1,
    WebSocketImpl: FakeWebSocket,
    cdpTargetImpl: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/page/fixture' }),
  });

  const result = await capture;
  assert.equal(result.accessToken, 'stored-access-fixture');
  assert.equal(result.refreshToken, 'stored-refresh-fixture');
  assert.equal(result.email, 'stored@example.invalid');
  assert.equal(result.user.id, 88);
  assert.ok(result.expiresAt > Date.now());
  assert.equal(FakeWebSocket.sent.some(message => message.method === 'Network.getResponseBody'), false);
});

test('JarvisAI ignores an expired stored token and waits for a fresh login response', async () => {
  FakeWebSocket.instances.length = 0;
  FakeWebSocket.sent.length = 0;
  FakeWebSocket.storageEntries = [
    ['auth_token', 'expired-access-fixture'],
    ['refresh_token', 'expired-refresh-fixture'],
    ['token_expires_at', String(Date.now() - 60_000)],
  ];
  FakeWebSocket.body = JSON.stringify({
    code: 0,
    data: {
      access_token: 'fresh-access-fixture',
      refresh_token: 'fresh-refresh-fixture',
      expires_in: 3600,
      user: { id: 99, email: 'fresh@example.invalid' },
    },
  });
  const capture = captureJarvisAISession({ port: 9222, isActive: () => true }, {
    origin: 'https://jarvisai.to',
    timeoutMs: 1000,
    pollMs: 1,
    WebSocketImpl: FakeWebSocket,
    cdpTargetImpl: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/page/fixture' }),
  });
  await waitFor(() => FakeWebSocket.sent.some(message => message.method === 'DOMStorage.getDOMStorageItems'));
  const socket = FakeWebSocket.instances[0];
  socket.emit({
    method: 'Network.responseReceived',
    params: {
      requestId: 'login-fresh',
      response: { url: 'https://jarvisai.to/api/v1/auth/login', status: 200 },
    },
  });
  socket.emit({ method: 'Network.loadingFinished', params: { requestId: 'login-fresh' } });

  const result = await capture;
  assert.equal(result.accessToken, 'fresh-access-fixture');
  assert.equal(result.refreshToken, 'fresh-refresh-fixture');
});
