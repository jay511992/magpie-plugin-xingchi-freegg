import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const packageRoot = resolve(process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url)));
const { createAjaxwsPlugin: loadPlugin } = await import(pathToFileURL(resolve(packageRoot, 'ajaxws.mjs')).href);
assert.equal(typeof loadPlugin, 'function');

const panelToken = 'fixture-panel-access';
const modelKey = 'fixture-model-key';
const state = { requests: [], claimed: true, tokens: [
  ...Array.from({ length: 100 }, (_, index) => ({ id: index + 1, status: 2, group: 'default' })),
  { id: 101, status: 1, group: 'default', expired_time: -1, key: 'fixture-masked-***' },
] };
const server = createServer(async (request, response) => {
  for await (const _chunk of request) { /* consume request body */ }
  const url = new URL(request.url, 'http://localhost');
  const path = url.pathname;
  state.requests.push({ method: request.method, path, search: url.search, authorization: request.headers.authorization });
  if (path === '/api/user/self' || path === '/api/user/checkin' || path.startsWith('/api/token/')) {
    assert.equal(request.headers.authorization, `Bearer ${panelToken}`);
    assert.equal(request.headers.cookie, undefined);
  }
  if (path.startsWith('/v1/')) {
    assert.equal(request.headers.authorization, `Bearer ${modelKey}`);
    assert.equal(request.headers.cookie, undefined);
  }
  const json = (value, headers = {}) => {
    response.writeHead(200, { 'content-type': 'application/json', ...headers });
    response.end(JSON.stringify(value));
  };
  if (path === '/api/user/auth/refresh' && request.method === 'POST') {
    assert.match(request.headers.cookie, /^new_api_refresh=fixture-refresh-cookie$/);
    assert.equal(request.headers.origin, `http://127.0.0.1:${server.address().port}`);
    return json({ success: true, data: {
      access_token: panelToken, token_type: 'Bearer', access_expires_at: Math.floor(Date.now() / 1000) + 900,
      user: { id: 51, username: 'package-smoke', role: 1 },
      session: { sid: 'fixture-session', current: true, expires_at: Math.floor(Date.now() / 1000) + 86400 },
    } }, { 'set-cookie': 'new_api_refresh=fixture-next-cookie; Path=/api/user/auth; HttpOnly; SameSite=Strict' });
  }
  if (path === '/api/token/') {
    const size = Number(url.searchParams.get('size'));
    const offset = (Number(url.searchParams.get('p')) - 1) * size;
    return json({ success: true, data: state.tokens.slice(offset, offset + size) });
  }
  if (path === '/api/token/101') return json({ success: true, data: { key: modelKey } });
  if (path === '/api/user/self') return json({ success: true, data: { id: 51, username: 'package-smoke', quota: 3750000 } });
  if (path === '/api/status') return json({ success: true, data: { checkin_enabled: true, quota_per_unit: 250000 } });
  if (path === '/api/user/checkin' && request.method === 'GET') return json({ success: true,
    data: { enabled: true, stats: { checked_in_today: state.claimed } } });
  if (path === '/api/user/checkin' && request.method === 'POST') throw new Error('Smoke fixture must not submit a claim');
  if (path === '/v1/models') return json({ data: [{ id: 'gpt-package-smoke' }] });
  if (path === '/v1/responses' && request.method === 'POST') return json({ id: 'package-smoke-response' });
  response.writeHead(404);
  response.end();
});
await new Promise(done => server.listen(0, '127.0.0.1', done));

try {
  const origin = `http://127.0.0.1:${server.address().port}`;
  const plugin = await loadPlugin({ client: { auth: {
    async set({ body }) { state.auth = structuredClone(body); },
    async lock(_options, work) { return work(structuredClone(state.auth)); },
  } } }, { sites: { ajaxws: { panelBaseUrl: origin, baseUrl: `${origin}/v1` } } }, {
    async openBrowserSession() {
      let open = true;
      return { isActive: () => open, async close() { open = false; }, async command(method) {
        if (method === 'Network.getCookies') return { cookies: [{ name: 'new_api_refresh', value: 'fixture-refresh-cookie',
          domain: '127.0.0.1', path: '/api/user/auth', httpOnly: true }] };
        return {};
      } };
    },
    fetchImpl(input, init) {
      const request = new Request(input, init);
      assert.equal(new URL(request.url).origin, origin, 'Package smoke must only contact its loopback fixture');
      return fetch(request);
    },
    modelEntry(model, baseUrl) { return { id: model.id, api: { id: model.id, url: baseUrl } }; },
  });
  const config = {};
  await plugin.config(config);
  assert.equal(config.provider.ajaxws.api, `${origin}/v1`);
  const login = await plugin.auth.methods.find(method => method.type === 'oauth').authorize({});
  const auth = await login.callback();
  assert.equal(auth.type, 'success');
  assert.equal(auth.panelToken, panelToken);
  assert.equal(auth.refresh, 'fixture-next-cookie');
  assert.equal(auth.key, modelKey);
  assert.equal(auth.access, modelKey);
  assert.equal(auth.metadata.checkinOnly, false);
  assert.deepEqual(state.requests.filter(request => request.path === '/api/token/').map(request => request.search),
    ['?p=1&size=100', '?p=2&size=100']);
  state.auth = auth;
  const getAuth = async () => structuredClone(state.auth);
  const usage = await plugin.auth.usage(getAuth);
  assert.equal(usage.balance, '15.00 USD');
  assert.match(usage.windows.find(window => window.name === '每日签到').display, /今天已签到/);
  assert.equal((await plugin.auth.checkin(getAuth)).outcome, 'done');
  assert.deepEqual(Object.keys(await plugin.provider.models({}, { auth })), ['gpt-package-smoke']);

  // 更新前保存的面板账号无需重登；目录刷新应持久化补齐模型 Key。
  const legacy = { ...auth, access: panelToken, metadata: { ...auth.metadata, checkinOnly: true } };
  delete legacy.key;
  state.auth = structuredClone(legacy);
  assert.deepEqual(Object.keys(await plugin.provider.models({}, { auth: legacy })), ['gpt-package-smoke']);
  assert.equal(state.auth.key, modelKey);
  assert.equal(state.auth.access, modelKey);
  assert.equal(state.auth.metadata.checkinOnly, false);
  assert.equal(state.auth.panelToken, panelToken);
  assert.equal(state.auth.refresh, 'fixture-next-cookie');

  const loader = await plugin.auth.loader(getAuth);
  const reply = await loader.fetch(`${origin}/v1/responses`, { method: 'POST', body: '{}' });
  assert.equal((await reply.json()).id, 'package-smoke-response');
  assert.equal(state.requests.filter(request => request.method === 'POST' && request.path === '/api/user/checkin').length, 0);
  console.log('AjaxWS package smoke passed: paginated key-free browser login, existing-account key persistence, balance, no-op daily claim, model catalog and request.');
} finally {
  server.closeAllConnections();
  await new Promise(done => server.close(done));
}
