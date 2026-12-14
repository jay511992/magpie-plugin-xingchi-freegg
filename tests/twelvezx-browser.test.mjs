import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureTwelveZXSession } from '../browser.mjs';

const ACCESS_TOKEN = 'fixture-access-token';
const REFRESH_COOKIE = 'fake-refresh-cookie';

class FakeWebSocket {
  static instances = [];
  static sent = [];
  static body = '';

  constructor(url) {
    this.url = url;
    FakeWebSocket.instances.push(this);
    setTimeout(() => this.onopen?.(), 0);
  }

  send(text) {
    const message = JSON.parse(text);
    FakeWebSocket.sent.push(message);
    if (message.method === 'Network.enable') {
      setTimeout(() => this.emit({ id: message.id, result: {} }), 0);
    } else if (message.method === 'Network.getResponseBody') {
      setTimeout(() => this.emit({
        id: message.id,
        result: { body: Buffer.from(FakeWebSocket.body).toString('base64'), base64Encoded: true },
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
  assert.fail('timed out waiting for the CDP Network listener');
}

test('12ZX captures the normal login response and refresh cookie without page evaluation', async () => {
  FakeWebSocket.instances.length = 0;
  FakeWebSocket.sent.length = 0;
  FakeWebSocket.body = JSON.stringify({
    success: true,
    data: { access_token: ACCESS_TOKEN },
  });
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
  assert.deepEqual(FakeWebSocket.sent.map(message => message.method), [
    'Network.enable', 'Network.getResponseBody',
  ]);
  assert.ok(FakeWebSocket.sent.every(message => !message.method.startsWith('Runtime.')));
});
