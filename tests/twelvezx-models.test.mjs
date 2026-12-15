import assert from 'node:assert/strict';
import test from 'node:test';
import { createTwelveZXModels } from '../twelvezx-models.mjs';

const BASE = 'https://api.12zx.net/v1';
const KEY = 'fixture-12zx-model';
const WEB = { type: 'oauth', access: 'fixture-web-only', refresh: 'fixture-refresh-only' };

function fixture(respond = () => Response.json({ data: [{ id: 'gpt-6.1-sol' }] }), options = {}) {
  const requests = [];
  const api = createTwelveZXModels({
    ...options,
    userAgent: 'fixture/1.0',
    async fetchImpl(request) {
      requests.push(request);
      return respond(request);
    },
  });
  return { ...api, requests };
}

test('12ZX key-only login validates the trimmed key with one read-only catalog request', async () => {
  const { method, requests } = fixture();
  assert.equal(method.type, 'api');
  assert.equal(method.id, 'key');
  assert.equal(method.prompts[0].type, 'password');
  assert.equal(method.prompts[0].key, 'apiKey');
  assert.deepEqual(await method.authorize({ apiKey: ` ${KEY} ` }), { type: 'success', key: KEY });
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.url, `${BASE}/models`);
  assert.equal(request.method, 'GET');
  assert.equal(request.headers.get('authorization'), `Bearer ${KEY}`);
  assert.equal(request.headers.get('user-agent'), 'fixture/1.0');
  assert.equal(request.headers.has('cookie'), false);
  assert.equal(request.credentials, 'omit');
  assert.equal(request.redirect, 'error');
});

test('12ZX rejects malformed key input before making requests', async () => {
  const { method, validateKey, requests } = fixture();
  assert.equal(validateKey(` ${KEY} `), KEY);
  for (const apiKey of [null, '', '  ', `Bearer ${KEY}`, `${KEY}\r\nx: bad`, JSON.stringify({ key: KEY })]) {
    assert.throws(() => validateKey(apiKey), /模型 API Key/);
    const result = await method.authorize({ apiKey });
    assert.equal(result.type, 'failed');
    assert.ok(!result.error.includes(KEY));
  }
  assert.equal(requests.length, 0);
});

test('12ZX respects a cancelled catalog refresh before contacting the provider', async () => {
  const { models, requests } = fixture();
  await assert.rejects(models({}, { auth: { key: KEY }, signal: AbortSignal.abort() }), /已取消/);
  assert.equal(requests.length, 0);
});

test('12ZX never treats a website access or refresh token as a model key', async () => {
  const { models, loader, requests } = fixture();
  for (const auth of [undefined, { type: 'api' }, WEB, { ...WEB, metadata: { modelKey: '' } }]) {
    assert.deepEqual(await models({}, { auth }), {});
    assert.deepEqual(await loader(async () => auth), {});
  }
  assert.equal(requests.length, 0);
});

test('12ZX keeps upstream limits with the site-wide override disabled and only advertises relevant reasoning levels', async () => {
  const { models, requests } = fixture(() => Response.json({ data: [
    null, { id: ' ' }, { id: 12 }, { id: 'x'.repeat(257) },
    { id: 'gpt-6.1-sol', context_length: 512000, max_output_tokens: 64000 },
    { id: 'gpt-6.3-astra', display_name: 'Astra', supports_tools: true },
    { id: 'gpt-6.3-astra-preview', context_window: 4096, output_limit: 8192 },
    { id: 'other' }, { id: 'other' },
  ] }), { contextWindow: 0 });
  const auth = { ...WEB, metadata: { modelKey: KEY } };
  const catalog = await models({}, { auth });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].headers.get('authorization'), `Bearer ${KEY}`);
  assert.deepEqual(Object.keys(catalog), ['gpt-6.1-sol', 'gpt-6.3-astra', 'gpt-6.3-astra-preview', 'other']);
  const astra = catalog['gpt-6.3-astra'];
  const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
  assert.deepEqual(astra.api, { id: astra.id, url: BASE, npm: '@ai-sdk/openai' });
  assert.equal(astra.name, 'Astra');
  assert.equal(astra.capabilities.toolcall, true);
  assert.equal(astra.capabilities.reasoning, true);
  assert.deepEqual(Object.keys(astra.variants), [...efforts, 'persistent']);
  assert.deepEqual(Object.keys(catalog['gpt-6.1-sol'].variants), efforts);
  assert.deepEqual(Object.keys(catalog['gpt-6.3-astra-preview'].variants), efforts);
  assert.deepEqual(catalog['gpt-6.1-sol'].limit, { context: 512000, output: 64000 });
  assert.equal(catalog['gpt-6.3-astra-preview'].limit.output, 4096);
  assert.deepEqual(catalog.other.variants, {});
  assert.deepEqual(catalog.other.limit, { context: 128000, output: 32768 });
  assert.equal(catalog.other.tool_call, false);
});

test('12ZX applies 400k to every model by default, including newly discovered models', async () => {
  const rows = [
    { id: 'gpt-6.1-sol', context_length: 1050000, max_output_tokens: 128000 },
    { id: 'gpt-6.3-astra', context_window: 128000 },
    { id: 'other' },
  ];
  const { models, requests } = fixture(() => Response.json({ data: rows }));
  const auth = { key: KEY };
  const first = await models({}, { auth });
  assert.deepEqual(Object.values(first).map(model => model.limit.context), [400000, 400000, 400000]);
  assert.equal(first['gpt-6.1-sol'].limit.output, 128000);
  assert.equal(first.other.limit.output, 32768);

  rows.push({ id: 'new-model', context_length: 8192, max_output_tokens: 500000 });
  const refreshed = await models({}, { auth, refresh: true });
  assert.deepEqual(Object.values(refreshed).map(model => model.limit.context), [400000, 400000, 400000, 400000]);
  assert.equal(refreshed['new-model'].limit.output, 400000);
  assert.equal(requests.length, 2);
  assert.ok(requests.every(request => request.method === 'GET' && request.url === `${BASE}/models`));
});

test('12ZX accepts one numeric site-wide context setting and clamps output to it', async () => {
  for (const contextWindow of [600000, '600000']) {
    const { models } = fixture(() => Response.json({ data: [
      { id: 'one', context_length: 128000, max_output_tokens: 700000 },
      { id: 'two', context_window: 1000000, output_limit: 64000 },
      { id: 'three' },
    ] }), { contextWindow });
    const catalog = await models({}, { auth: { ...WEB, metadata: { modelKey: KEY } } });
    assert.deepEqual(Object.values(catalog).map(model => model.limit.context), [600000, 600000, 600000]);
    assert.deepEqual(Object.values(catalog).map(model => model.limit.output), [600000, 64000, 32768]);
  }
});

test('12ZX validates the context option before any provider request', () => {
  for (const contextWindow of [null, true, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1, '', '400k', {}, []]) {
    assert.throws(() => fixture(undefined, { contextWindow }), /twelvezxContext/);
  }
});

test('12ZX disabling the override uses valid upstream fields before the original fallback', async () => {
  for (const contextWindow of [0, '0']) {
    const { models } = fixture(() => Response.json({ data: [
      { id: 'one', context_length: 0, context_window: 64000, max_output_tokens: 128000 },
      { id: 'two', context_length: 'bad', context_window: '512000', output_limit: 64000 },
      { id: 'three', context_length: -1, context_window: null },
    ] }), { contextWindow });
    const catalog = await models({}, { auth: { key: KEY } });
    assert.deepEqual(Object.values(catalog).map(model => model.limit), [
      { context: 64000, output: 64000 },
      { context: 512000, output: 64000 },
      { context: 128000, output: 32768 },
    ]);
  }
});

test('12ZX catalog login reports empty, malformed, denied and unavailable catalogs without echoing upstream secrets', async () => {
  for (const [respond, expected] of [
    [() => Response.json({ data: [] }), /没有可用模型/],
    [() => Response.json({ data: { key: KEY } }), /格式异常/],
    [() => Response.json({ error: KEY }, { status: 401 }), /无效/],
    [() => Response.json({ error: KEY }, { status: 403 }), /权限/],
    [() => Response.json({ error: KEY }, { status: 429 }), /限流/],
    [() => new Response(KEY, { status: 502 }), /502/],
    [() => { throw new Error(KEY); }, /无法连接/],
  ]) {
    const { method, requests } = fixture(respond);
    const result = await method.authorize({ apiKey: KEY });
    assert.equal(result.type, 'failed');
    assert.match(result.error, expected);
    assert.ok(!result.error.includes(KEY));
    assert.equal(requests.length, 1);
  }
});

test('12ZX forwards streaming Responses with the current key and preserves host headers, not credentials', async () => {
  const stream = new Response('data: fixture\n\n', { headers: { 'content-type': 'text/event-stream' } });
  const { loader, requests } = fixture(() => stream);
  let auth = { ...WEB, metadata: { modelKey: KEY } };
  const client = await loader(async () => auth);
  assert.equal(client.baseURL, BASE);
  assert.equal(client.apiKey, KEY);
  auth = { ...WEB, metadata: { modelKey: 'fixture-replaced-key' } };
  const body = JSON.stringify({ model: 'gpt-6.3-astra', stream: true, reasoning: { effort: 'persistent' } });
  const headers = { authorization: 'Bearer stale', 'content-type': 'application/json',
    accept: 'text/event-stream', 'user-agent': 'fixture-host/2', 'x-request-id': 'fixture-123' };
  const removed = [
    'host', 'cookie', 'proxy-authorization', 'api-key', 'x-api-key', 'x-goog-api-key',
    'x-auth-token', 'x-access-token',
  ];
  for (const key of removed) headers[key] = 'foreign';
  const response = await client.fetch(new Request(`${BASE}/responses`, { method: 'POST', headers, body }));
  assert.equal(response, stream);
  assert.equal(response.bodyUsed, false);
  assert.equal(await response.text(), 'data: fixture\n\n');
  const [request] = requests;
  assert.equal(request.url, `${BASE}/responses`);
  assert.equal(request.method, 'POST');
  assert.equal(request.redirect, 'error');
  assert.equal(request.credentials, 'omit');
  assert.equal(request.headers.get('authorization'), 'Bearer fixture-replaced-key');
  assert.equal(request.headers.get('x-request-id'), 'fixture-123');
  assert.equal(request.headers.get('user-agent'), 'fixture-host/2');
  assert.equal(request.headers.get('accept'), 'text/event-stream');
  for (const key of removed) assert.equal(request.headers.has(key), false);
  assert.equal(await request.text(), body);
  auth = WEB;
  await assert.rejects(client.fetch('responses', { method: 'POST', body }), /未配置/);
  assert.equal(requests.length, 1);
});

test('12ZX supports non-streaming Chat Completions and keeps ordinary JSON errors intact', async () => {
  const upstream = Response.json({ error: { message: 'fixture input rejected' } }, { status: 422 });
  const { loader, requests } = fixture(() => upstream);
  const client = await loader(async () => ({ type: 'api', key: KEY, metadata: { modelKey: 'ignored' } }));
  const body = JSON.stringify({ model: 'other', messages: [], stream: false });
  const response = await client.fetch('chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body,
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, `${BASE}/chat/completions`);
  assert.equal(requests[0].headers.get('authorization'), `Bearer ${KEY}`);
  assert.equal(await requests[0].text(), body);
  assert.equal(response.status, 422);
  assert.deepEqual(await response.json(), { error: { message: 'fixture input rejected' } });
});

test('12ZX refuses requests outside the two approved model POST endpoints', async () => {
  const { loader, requests } = fixture();
  const client = await loader(async () => ({ type: 'api', key: KEY }));
  for (const url of [
    'https://other.invalid/v1/responses', 'http://api.12zx.net/v1/responses',
    `${BASE}/models`, `${BASE}/responses?test=1`, '/api/user/self', '/v1/chat/completions/other',
  ]) {
    await assert.rejects(client.fetch(url, { method: 'POST' }), /12ZX/);
  }
  await assert.rejects(client.fetch(`${BASE}/responses`, { method: 'GET' }), /POST/);
  assert.equal(requests.length, 0);
});
