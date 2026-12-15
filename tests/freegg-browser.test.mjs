import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureFreeggSession, startFreeggGithubOAuth } from '../browser.mjs';

class FakeWebSocket {
  static instances = [];
  static sent = [];
  static replies = [];
  constructor(url) {
    this.url = url;
    FakeWebSocket.instances.push(this);
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    setTimeout(() => this.onopen?.(), 0);
  }
  send(text) {
    const message = JSON.parse(text);
    FakeWebSocket.sent.push(message);
    ;(this.sent ??= []).push(message);
    const reply = FakeWebSocket.replies[message.method]?.(message);
    if (reply) {
      setTimeout(() => this.onmessage?.({ data: JSON.stringify({ id: message.id, ...reply }) }), 0);
    }
  }
  close() {}
}

const fakeTarget = () => Promise.resolve({
  webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/fake',
});

test('captureFreeggSession confirms via hint cookie and saves the rotated cookie', async t => {
  const accessExpiry = Math.floor(Date.now() / 1000) + 900;
  const bundle = {
    success: true,
    data: {
      access_token: 'access-token',
      access_expires_at: accessExpiry,
      session: { expires_at: Math.floor(Date.now() / 1000) + 30 * 24 * 3600 },
      user: { id: 51, username: 'freegg-fixture' },
    },
  };
  FakeWebSocket.replies = {
    'Network.enable': () => ({ result: {} }),
    'Runtime.evaluate': message => {
      const expr = String(message.params?.expression ?? '');
      if (expr.includes('new_api_has_session')) return { result: { result: { value: true } } };
      if (expr.includes('/api/user/auth/refresh')) return { result: { result: { value: bundle } } };
      return { result: { result: { value: null } } };
    },
    'Network.getCookies': () => ({ result: { cookies: [{ name: 'new_api_refresh', value: 'rotated-cookie' }] } }),
  };
  const original = globalThis.WebSocket;
  globalThis.WebSocket = FakeWebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  const found = await captureFreeggSession(
    { port: 9222, origin: 'https://freegg.app' },
    { pollMs: 1, confirmRetryMs: 1, WebSocketImpl: FakeWebSocket, cdpTargetImpl: fakeTarget },
  );
  assert.equal(found.access, 'access-token');
  assert.equal(found.refresh, 'rotated-cookie');
  assert.equal(found.expires, accessExpiry * 1000);
  assert.ok(found.expires < bundle.data.session.expires_at * 1000);
  assert.equal(found.user.id, 51);
});

test('captureFreeggSession uses the short access-token TTL when only the long session expiry is returned', async t => {
  const startedAt = Date.now();
  const bundle = {
    success: true,
    data: {
      access_token: 'not-a-jwt',
      session: { expires_at: Math.floor(Date.now() / 1000) + 30 * 24 * 3600 },
      user: { id: 52, username: 'freegg-fallback' },
    },
  };
  FakeWebSocket.replies = {
    'Network.enable': () => ({ result: {} }),
    'Runtime.evaluate': message => {
      const expr = String(message.params?.expression ?? '');
      if (expr.includes('new_api_has_session')) return { result: { result: { value: true } } };
      if (expr.includes('/api/user/auth/refresh')) return { result: { result: { value: bundle } } };
      return { result: { result: { value: null } } };
    },
    'Network.getCookies': () => ({ result: { cookies: [{ name: 'new_api_refresh', value: 'rotated-cookie' }] } }),
  };
  const original = globalThis.WebSocket;
  globalThis.WebSocket = FakeWebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  FakeWebSocket.instances.length = 0;
  const found = await captureFreeggSession(
    { port: 9222, origin: 'https://freegg.app' },
    { pollMs: 1, confirmRetryMs: 1, WebSocketImpl: FakeWebSocket, cdpTargetImpl: fakeTarget },
  );
  assert.ok(found.expires >= startedAt + 15 * 60 * 1000);
  assert.ok(found.expires <= Date.now() + 15 * 60 * 1000);
  assert.ok(found.expires < bundle.data.session.expires_at * 1000);
});

test('captureFreeggSession prefers the confirm response set-cookie event', async t => {
  const bundle = {
    success: true,
    data: {
      access_token: 'access-token',
      session: { expires_at: Math.floor(Date.now() / 1000) + 3600 },
      user: { id: 53, username: 'freegg-events' },
    },
  };
  FakeWebSocket.replies = {
    'Network.enable': () => ({ result: {} }),
    'Runtime.evaluate': message => {
      const expr = String(message.params?.expression ?? '');
      if (expr.includes('new_api_has_session')) return { result: { result: { value: true } } };
      if (expr.includes('/api/user/auth/refresh')) return { result: { result: { value: bundle } } };
      return { result: { result: { value: null } } };
    },
    'Network.getCookies': () => ({ result: { cookies: [] } }),
  };
  const original = globalThis.WebSocket;
  globalThis.WebSocket = FakeWebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  FakeWebSocket.instances.length = 0;
  const pending = captureFreeggSession(
    { port: 9222, origin: 'https://freegg.app' },
    { pollMs: 1, confirmRetryMs: 1, WebSocketImpl: FakeWebSocket, cdpTargetImpl: fakeTarget },
  );
  await new Promise(r => setTimeout(r, 30));
  const ws = FakeWebSocket.instances.find(instance => (instance.sent ?? []).some(m => m.method === 'Network.enable'));
  ws.onmessage?.({ data: JSON.stringify({ method: 'Network.responseReceivedExtraInfo', params: { headers: { 'set-cookie': 'new_api_refresh=event-rotated; Path=/api/user/auth; HttpOnly' } } }) });
  const found = await pending;
  assert.equal(found.refresh, 'event-rotated');
});

test('captureFreeggSession retries the confirmation after a failure', async t => {
  const bundle = {
    success: true,
    data: {
      access_token: 'access-token',
      session: { expires_at: Math.floor(Date.now() / 1000) + 3600 },
      user: { id: 54, username: 'freegg-retry' },
    },
  };
  let evalCalls = 0;
  FakeWebSocket.replies = {
    'Network.enable': () => ({ result: {} }),
    'Runtime.evaluate': message => {
      const expr = String(message.params?.expression ?? '');
      if (expr.includes('new_api_has_session')) return { result: { result: { value: true } } };
      if (expr.includes('/api/user/auth/refresh')) {
        evalCalls++;
        if (evalCalls === 1) return { result: { result: { value: { success: false, message: 'Too Many Requests' } } } };
        return { result: { result: { value: bundle } } };
      }
      return { result: { result: { value: null } } };
    },
    'Network.getCookies': () => ({ result: { cookies: [{ name: 'new_api_refresh', value: 'rotated-cookie' }] } }),
  };
  const original = globalThis.WebSocket;
  globalThis.WebSocket = FakeWebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  const found = await captureFreeggSession(
    { port: 9222, origin: 'https://freegg.app' },
    { pollMs: 1, confirmRetryMs: 5, timeoutMs: 3000, WebSocketImpl: FakeWebSocket, cdpTargetImpl: fakeTarget },
  );
  assert.equal(found.refresh, 'rotated-cookie');
  assert.equal(found.user.id, 54);
  assert.equal(evalCalls, 2);
});

test('captureFreeggSession times out clearly when the user never signs in', async t => {
  FakeWebSocket.replies = {
    'Network.enable': () => ({ result: {} }),
    'Runtime.evaluate': message => {
      const expr = String(message.params?.expression ?? '');
      if (expr.includes('new_api_has_session')) return { result: { result: { value: false } } };
      return { result: { result: { value: null } } };
    },
  };
  const original = globalThis.WebSocket;
  globalThis.WebSocket = FakeWebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  await assert.rejects(
    captureFreeggSession(
      { port: 9222, origin: 'https://freegg.app' },
      { timeoutMs: 120, pollMs: 10, confirmRetryMs: 10, WebSocketImpl: FakeWebSocket, cdpTargetImpl: fakeTarget },
    ),
    /登录超时/,
  );
});

test('startFreeggGithubOAuth drives state request and Page.navigate over CDP', async t => {
  const stateReply = { status: 200, body: JSON.stringify({ success: true, data: { flow_token: 'flow-1' } }) };
  FakeWebSocket.replies = {
    'Runtime.evaluate': message => {
      const expr = String(message.params?.expression ?? '');
      if (expr.includes('readyState')) return { result: { result: { value: true } } };
      if (expr.includes('/api/oauth/state')) return { result: { result: { value: stateReply } } };
      if (expr.includes('/api/status')) return { result: { result: { value: 'client-123' } } };
      return { result: { result: { value: null } } };
    },
    'Page.navigate': message => ({ result: { frameId: 'f', url: message.params?.url } }),
  };
  const original = globalThis.WebSocket;
  globalThis.WebSocket = FakeWebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  const navigated = [];
  const cdpTargetImpl = async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/fake' });
  const url = await startFreeggGithubOAuth(
    { port: 9222, origin: 'https://freegg.app' },
    {
      pollMs: 1,
      WebSocketImpl: FakeWebSocket,
      cdpTargetImpl: async (port, prefix) => {
        navigated.push(prefix);
        return cdpTargetImpl();
      },
    },
  );
  assert.equal(url, 'https://github.com/login/oauth/authorize?client_id=client-123&state=flow-1&scope=user%3Aemail');
  assert.ok(FakeWebSocket.sent.some(m => m.method === 'Page.navigate' && m.params.url === url));
  assert.ok(FakeWebSocket.sent.some(m => m.method === 'Runtime.evaluate' && String(m.params.expression).includes('/api/oauth/state')));
});

test('startFreeggGithubOAuth surfaces the site error instead of waiting', async t => {
  FakeWebSocket.replies = {
    'Runtime.evaluate': message => {
      const expr = String(message.params?.expression ?? '');
      if (expr.includes('readyState')) return { result: { result: { value: true } } };
      if (expr.includes('/api/oauth/state')) {
        return { result: { result: { value: { status: 403, body: JSON.stringify({ success: false, message: 'State parameter is empty or mismatched' }) } } } };
      }
      return { result: { result: { value: null } } };
    },
  };
  const original = globalThis.WebSocket;
  globalThis.WebSocket = FakeWebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  const error = await startFreeggGithubOAuth(
    { port: 9222, origin: 'https://freegg.app' },
    { pollMs: 1, WebSocketImpl: FakeWebSocket, cdpTargetImpl: fakeTarget },
  ).catch(e => e);
  assert.match(error.message, /State parameter/);
});
