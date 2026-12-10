import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';

const directory = process.env.MAGPIE_PLUGIN_UNDER_TEST ?? fileURLToPath(new URL('../', import.meta.url));
const plugins = await import(pathToFileURL(join(directory, 'index.mjs')).href);
const TOKEN = 'fixture-yonghe-panel-session';
const API_KEY = 'fixture-yonghe-model-key';
const nativeFetch = globalThis.fetch;

async function fixture(t, initial = {}, options = {}) {
  const state = { enabled: true, checked: false, requests: [], ...initial };
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    state.requests.push({ method: request.method, path, headers: request.headers, userAgent: request.headers['user-agent'],
      body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined });
    const json = (data, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(data));
    };
    const panel = data => json({ code: 0, data });
    if (path === '/api/v1/user/profile') {
      return panel({ id: 17, email: 'yonghe@example.test', balance: 20.99 });
    }
    if (path === '/api/v1/auth/refresh') return panel({
    access_token: 'renewed-access', refresh_token: 'rotated-refresh', expires_in: 3600,
    });
    if (path === '/api/v1/groups/available') return panel(state.grouped
      ? [{ id: 7, name: 'Fixture', rate_multiplier: 1 }] : []);
    if (path === '/api/v1/keys') return panel([{ id: 1, group_id: 7, key: API_KEY, status: 'active' }]);
    if (path === '/api/v1/usage/dashboard/stats') return panel({
      today_actual_cost: 0.5, total_actual_cost: 2.5, today_requests: 7, today_tokens: 100,
    });
    if (path === '/v1/usage') return json({ balance: 20.99, unit: 'CNY', usage: {} });
    if (path === '/v1/models') return json({ data: [{ id: 'gpt-fixture', display_name: 'Fixture Model' }] });
    if (path === '/api/checkin/status') return panel(state.malformed ? { enabled: true } : {
      enabled: state.enabled, checked: state.checked, today_amount: 5,
      streak: 3, month_total: 15, balance: 20.99, notice: '每天签到即可领取余额',
    });
    if (path.startsWith('/api/checkin') && request.method === 'POST') {
      if (state.unconfirmed) return panel({});
      if (state.redirect) {
        response.writeHead(307, { location: '/api/checkin/' });
        return response.end();
      }
      state.checked = true;
      return panel({ amount: 5, streak: 4, month_total: 20, balance: 25.99 });
    }
    if (path === '/v1/responses') return json({ err_type: 'cyber_policy',
      error: { code: 'client_not_allowed', message: 'max is not supported, retry with xhigh' },
    }, 403);
    return json({ error: `Unexpected fixture endpoint: ${path}` }, 404);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const workspace = await mkdtemp(join(tmpdir(), 'magpie-yonghe-'));
  t.after(async () => {
    globalThis.fetch = nativeFetch;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(workspace, { recursive: true, force: true });
  });
  globalThis.fetch = (input, init) => {
    const request = new Request(input, init);
    const source = new URL(request.url);
    assert.equal(source.origin, 'https://a.12300.top');
    return nativeFetch(new Request(new URL(source.pathname + source.search, origin), request));
  };
  const plugin = await plugins.YonghePlugin({ directory: workspace }, options);
  const auth = { type: 'api', key: API_KEY, accountId: 'yonghe@example.test',
    metadata: { site: 'yonghe', accessToken: TOKEN } };
  return { plugin, auth, state };
}

test('Yonghe web-token login keeps its own origin, identity and panel UI header', async t => {
  const f = await fixture(t, {}, { baseUrl: 'https://example.invalid/v1', panelBaseUrl: 'https://example.invalid' });
  const method = f.plugin.auth.methods.find(entry => entry.label.includes('网页令牌'));
  const result = await method.authorize({ accessToken: TOKEN, apiKey: API_KEY });
  assert.equal(result.type, 'success');
  assert.equal(result.metadata.site, 'yonghe');
  assert.equal(result.accountId, 'yonghe@example.test');
  assert.equal(f.plugin.provider.id, 'yonghe');
  assert.ok(f.state.requests.some(request => request.path === '/api/v1/user/profile'));
  assert.ok(f.state.requests.every(request => request.headers.authorization === `Bearer ${TOKEN}`));
  assert.ok(f.state.requests.every(request => request.headers['x-user-ui-request'] === '1'));
  assert.ok(f.state.requests.every(request => String(request.userAgent).startsWith('codex_cli_rs/')));
  assert.ok(f.state.requests.every(request => request.headers.originator === 'codex_cli_rs'));
  assert.ok(f.state.requests.every(request =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(request.headers['x-codex-window-id'])));
  assert.ok(f.state.requests.every(request =>
    request.headers['x-codex-window-id'] === request.headers['session-id']));
  assert.equal(f.state.requests.filter(request => request.method === 'POST').length, 0);
});

test('Yonghe maps the userAgent preset opencode to a full client UA for blind requests', async t => {
  const f = await fixture(t, {}, { baseUrl: 'https://example.invalid/v1', panelBaseUrl: 'https://example.invalid',
    userAgent: 'opencode' });
  const method = f.plugin.auth.methods.find(entry => entry.label.includes('网页令牌'));
  const result = await method.authorize({ accessToken: TOKEN, apiKey: API_KEY });
  assert.equal(result.type, 'success');
  assert.ok(f.state.requests.every(request => request.userAgent === 'opencode/1.19.6'));
});

test('Yonghe maps widget fields and claims once with its panel token rather than the model key', async t => {
  const f = await fixture(t);
  const result = await f.plugin.auth.checkin(async () => f.auth);
  assert.equal(result.outcome, 'claimed');
  assert.equal(result.credit, 5);
  assert.equal(result.streak, 4);
  assert.match(result.message, /¥5/);
  assert.equal((await f.plugin.auth.checkin(async () => f.auth)).outcome, 'done');
  assert.equal(f.state.requests.filter(request => request.method === 'POST').length, 1);
  assert.ok(f.state.requests.every(request => request.path.startsWith('/api/checkin')));
  assert.ok(f.state.requests.every(request => request.headers.authorization === `Bearer ${TOKEN}`));
  assert.ok(f.state.requests.every(request => request.headers['x-user-ui-request'] === undefined));
});

test('Yonghe session refresh keeps its model key without sending the panel UI header', async t => {
  const f = await fixture(t);
  const result = await f.plugin.auth.refresh({ ...f.auth, metadata: {
    ...f.auth.metadata, refreshToken: 'fixture-yonghe-refresh',
  } });
  assert.equal(result.access, API_KEY);
  assert.equal(result.panelToken, 'renewed-access');
  assert.equal(result.refresh, 'rotated-refresh');
  assert.equal(result.metadata.site, 'yonghe');
  assert.equal(f.state.requests.length, 1);
  assert.equal(f.state.requests[0].path, '/api/v1/auth/refresh');
  assert.equal(f.state.requests[0].headers['x-user-ui-request'], undefined);
  assert.deepEqual(f.state.requests[0].body, { refresh_token: 'fixture-yonghe-refresh' });
});

test('Yonghe does not post for checked, disabled, malformed or API-key-only accounts', async t => {
  for (const [initial, outcome] of [
    [{ checked: true }, 'done'], [{ enabled: false }, 'inactive'], [{ malformed: true }, 'failed'],
  ]) {
    const f = await fixture(t, initial);
    assert.equal((await f.plugin.auth.checkin(async () => f.auth)).outcome, outcome);
    assert.equal(f.state.requests.filter(request => request.method === 'POST').length, 0);
  }
  const f = await fixture(t);
  assert.equal((await f.plugin.auth.checkin(async () => ({ type: 'api', key: API_KEY }))).outcome, 'ineligible');
  assert.equal(f.state.requests.length, 0);
});

test('Yonghe refuses claim redirects without repeating the POST', async t => {
  const f = await fixture(t, { redirect: true });
  assert.equal((await f.plugin.auth.checkin(async () => f.auth)).outcome, 'failed');
  assert.equal(f.state.requests.filter(request => request.method === 'POST').length, 1);
});

test('Yonghe does not report an unknown claim response as credited or repeat the POST', async t => {
  const f = await fixture(t, { unconfirmed: true });
  const result = await f.plugin.auth.checkin(async () => f.auth);
  assert.equal(result.outcome, 'failed');
  assert.match(result.message, /无法确认/);
  assert.equal(result.credit, undefined);
  assert.equal(f.state.requests.filter(request => request.method === 'POST').length, 1);
});

test('Yonghe usage shows widget status without automatically submitting a checkin', async t => {
  const f = await fixture(t);
  const usage = await f.plugin.auth.usage(async () => f.auth);
  assert.equal(usage.balance, '20.99 CNY');
  assert.match(usage.windows.find(window => window.name === '每日签到').display, /今日可签到.*¥5/);
  assert.equal(f.state.requests.filter(request => request.method === 'POST').length, 0);
  for (const request of f.state.requests) {
    assert.equal(request.headers.authorization, `Bearer ${request.path.startsWith('/v1/') ? API_KEY : TOKEN}`);
    assert.equal(request.headers['x-user-ui-request'], request.path.startsWith('/api/v1/') ? '1' : undefined);
  }
});

test('Yonghe refreshes both plain and grouped model catalogs without generating probe requests', async t => {
  for (const grouped of [false, true]) {
    const f = await fixture(t, { grouped });
    const auth = grouped ? f.auth : { type: 'api', key: API_KEY };
    const models = await f.plugin.provider.models({ models: {} }, { auth });
    assert.deepEqual(Object.keys(models), ['gpt-fixture']);
    assert.ok(Object.values(models).every(model =>
      model.tool_call === false && model.capabilities.toolcall === false));
    assert.ok(f.state.requests.some(request => request.path === '/v1/models'));
    assert.equal(f.state.requests.filter(request => request.method !== 'GET').length, 0);
    assert.equal(f.state.requests.filter(request => request.path === '/v1/responses').length, 0);
  }
});

test('Yonghe explicit cyber_policy stops before UA or reasoning-effort fallback', async t => {
  const f = await fixture(t, {}, { userAgent: 'cursor' });
  const loader = await f.plugin.auth.loader(async () => f.auth);
  const response = await loader.fetch('https://a.12300.top/v1/responses', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-6-astra', input: 'local fixture', reasoning: { effort: 'max' } }),
  });
  const result = await response.json();
  assert.equal(result.err_type, 'cyber_policy');
  assert.doesNotMatch(result.error.message, /重试|retry/i);
  assert.equal(f.state.requests.length, 1);
});
