import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as plugins from '../index.mjs';

const TOKEN = 'freegg-readonly-' + 's'.repeat(24);
const API_KEY = 'sk-freegg-model-' + 'k'.repeat(24);

function reply(response, value, status = 200) {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(value));
}

async function fixture(t, initial = {}) {
  const state = { requests: [], ...initial };
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const path = new URL(request.url, 'http://localhost').pathname;
    const body = chunks.length ? Buffer.concat(chunks).toString() : undefined;
    state.requests.push({ method: request.method, path, authorization: request.headers.authorization, body });
    if (state.statusCode) return reply(response, { success: false }, state.statusCode);
    if (state.malformed) return reply(response, { success: true, data: { quota: 'unknown' } });
    if (state.redirect) {
      response.writeHead(302, { location: state.redirect });
      return response.end();
    }
    if (path === '/api/user/self') return reply(response, {
      success: true, data: { id: 51, username: 'freegg-fixture', quota: 3750000 },
    });
    if (path === '/api/status') return reply(response, {
      success: true, data: { checkin_enabled: false, quota_per_unit: 250000 },
    });
    if (path === '/v1/models') return reply(response, { data: [{ id: 'gpt-fixture', display_name: 'Fixture Model' }] });
    if (path === '/v1/responses') return reply(response, { id: 'fixture-response' });
    return reply(response, { error: `Unexpected fixture request: ${request.method} ${path}` }, 404);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const directory = await mkdtemp(join(tmpdir(), 'magpie-xingchi-freegg-'));
  const plugin = typeof plugins.FreeggPlugin === 'function'
    ? await plugins.FreeggPlugin({ directory }, {
      sites: { freegg: { apiBaseUrl: origin, panelBaseUrl: origin, baseUrl: `${origin}/v1` } },
    })
    : undefined;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  return { plugin, origin, state };
}

test('FreeGG is an independently exported Magpie provider', async () => {
  assert.equal(typeof plugins.FreeggPlugin, 'function');
  const provider = await plugins.FreeggPlugin({ directory: tmpdir() }, {});
  assert.equal(provider.auth.provider, 'freegg');
  assert.equal(provider.provider.id, 'freegg');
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
  const loader = await f.plugin.auth.loader(async () => ({ type: 'api', key: API_KEY }));
  const response = await loader.fetch(`${f.origin}/v1/responses`, { method: 'POST', body: '{}' });
  assert.equal(response.status, 200);
  assert.equal(f.state.requests.at(-1).authorization, `Bearer ${API_KEY}`);
  await assert.rejects(loader.fetch('https://example.invalid/v1/responses'), /同源/);
  assert.ok(f.state.requests.every(request => request.authorization !== `Bearer ${API_KEY}` || request.path.startsWith('/v1/')));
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
  for (const method of f.plugin.auth.methods) {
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
