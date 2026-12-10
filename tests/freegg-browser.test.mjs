import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureFreeggSession } from '../browser.mjs';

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

test('captureFreeggSession polls the page bundle and reads the rotated cookie', async t => {
  const bundle = {
    success: true,
    data: {
      access_token: 'access-token',
      session: { expires_at: Math.floor(Date.now() / 1000) + 3600 },
      user: { id: 51, username: 'freegg-fixture' },
    },
  };
  FakeWebSocket.replies = {
    'Runtime.evaluate': () => ({ result: { result: { value: bundle } } }),
    'Network.getCookies': () => ({ result: { cookies: [{ name: 'new_api_refresh', value: 'rotated-cookie' }] } }),
  };
  const original = globalThis.WebSocket;
  globalThis.WebSocket = FakeWebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  const found = await captureFreeggSession(
    { port: 9222, origin: 'https://freegg.app' },
    { WebSocketImpl: FakeWebSocket, cdpTargetImpl: fakeTarget },
  );
  assert.equal(found.access, 'access-token');
  assert.equal(found.refresh, 'rotated-cookie');
  assert.equal(found.user.id, 51);
  assert.ok(FakeWebSocket.sent.some(message => message.method === 'Runtime.evaluate'));
  assert.ok(FakeWebSocket.sent.some(message => message.method === 'Network.getCookies'));
});

test('captureFreeggSession fails clearly when the cookie is missing', async t => {
  const bundle = { success: true, data: { access_token: 'access-token', session: { expires_at: 1 } } };
  FakeWebSocket.replies = {
    'Runtime.evaluate': () => ({ result: { result: { value: bundle } } }),
    'Network.getCookies': () => ({ cookies: [] }),
  };
  const original = globalThis.WebSocket;
  globalThis.WebSocket = FakeWebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  await assert.rejects(
    captureFreeggSession(
      { port: 9222, origin: 'https://freegg.app' },
      { WebSocketImpl: FakeWebSocket, cdpTargetImpl: fakeTarget },
    ),
    /Cookie/,
  );
});
