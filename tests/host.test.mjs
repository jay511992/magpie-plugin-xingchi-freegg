import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

async function runtime() {
  if (process.env.MAGPIE_HOST && process.env.MAGPIE_BUN) return { host: process.env.MAGPIE_HOST, bun: process.env.MAGPIE_BUN };
  const cache = join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'magpie');
  try {
    const folder = join(cache, 'plugin-host');
    const candidates = await Promise.all((await readdir(folder)).filter(name => /^host-.*\.js$/.test(name)).map(async name => ({
      path: join(folder, name), modified: (await stat(join(folder, name))).mtimeMs,
    })));
    candidates.sort((a, b) => b.modified - a.modified);
    const versions = (await readdir(join(cache, 'bun'))).filter(name => /^\d+\.\d+\.\d+$/.test(name))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    const bun = join(cache, 'bun', versions[0], process.platform === 'win32' ? 'magpie-bun.exe' : 'magpie-bun');
    await stat(bun);
    if (candidates[0]) return { host: candidates[0].path, bun };
  } catch {}
}

async function hostFixture(t, executable) {
  const output = process.env.MAGPIE_TEST_OUTPUT ?? tmpdir();
  await mkdir(output, { recursive: true });
  const directory = await mkdtemp(join(output, 'magpie-eleven-provider-'));
  const authPath = join(directory, 'fixture-accounts.json');
  const pluginPath = process.env.MAGPIE_PLUGIN_UNDER_TEST ?? fileURLToPath(new URL('../', import.meta.url));
  const preload = fileURLToPath(new URL('./fixtures/route-fetch.mjs', import.meta.url));
  const key = slot => `fixture-model-key-${slot}-` + 'k'.repeat(24);
  const token = slot => `fixture-panel-session-${slot}-` + 's'.repeat(24);
  const refresh = 'fixture-refresh-' + 'r'.repeat(24);
  const renewed = 'fixture-renewed-' + 'n'.repeat(24);
  const nextRefresh = 'fixture-next-refresh-' + 'f'.repeat(24);
  const claimed = new Set([2]);
  const traffic = [];
  const state = { claimPosts: 0, refreshPosts: 0, expired: false, perksDone: false, twelveChecked: false };
  const server = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
      const path = new URL(request.url, 'http://localhost').pathname;
      const authorization = request.headers.authorization?.slice(7);
      const slot = authorization === token(2) || authorization === key(2) ? 2 : 1;
      const source = request.headers['x-magpie-fixture-origin'];
      traffic.push({ method: request.method, path, slot, source });
      const json = (value, status = 200) => {
        response.statusCode = status;
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify(value));
      };
      const panel = data => json({ code: 0, data });
      if (source === 'https://freegg.app' && state.freegg) {
        const site = state.freegg;
        const success = data => json({ success: true, data });
        if (path === '/api/user/auth/refresh' && request.method === 'POST') {
          assert.equal(request.headers.origin, source);
          assert.equal(request.headers.cookie, `new_api_refresh=${site.refresh}`);
          assert.equal(request.headers.authorization, undefined);
          // Invalidate the previous pair on every refresh, including across host restarts.
          state.refreshPosts++;
          site.refresh = `${nextRefresh}-${state.refreshPosts}`;
          site.access = `${renewed}-${state.refreshPosts}`;
          response.setHeader('set-cookie', `new_api_refresh=${site.refresh}; Path=/api/user/auth; HttpOnly; Secure`);
          const now = Math.floor(Date.now() / 1000);
          site.accessExpires = now + 900;
          return success({ access_token: site.access, access_expires_at: site.accessExpires,
            session: { expires_at: now + 30 * 86400 } });
        }
        assert.equal(request.method, 'GET');
        assert.equal(request.headers.cookie, undefined);
        if (path === '/api/status') {
          assert.equal(request.headers.authorization, undefined);
          return success({ checkin_enabled: site.enabled, quota_per_unit: 250000 });
        }
        // Magpie builds provider info before usage/checkin. This account has no model keys.
        if (path === '/api/user/self' && request.headers.authorization !== `Bearer ${site.access}`) {
          return json({ success: false, code: 'AUTH_TOKEN_EXPIRED' }, 401);
        }
        assert.equal(request.headers.authorization, `Bearer ${site.access}`);
        if (path === '/api/token/') return success({ items: [], total: 0 });
        if (path === '/api/user/self') return success({ id: 51, username: 'freegg-fixture', quota: 3750000 });
        if (path === '/api/user/checkin') {
          if (site.checkinError) return json({ success: false }, 503);
          return success({ enabled: true, stats: { checked_in_today: site.checked } });
        }
        return json({ error: 'Unexpected FreeGG fixture endpoint' }, 404);
      }
      if (source === 'https://api.12zx.net') {
        const user = { id: 12, username: 'twelve-fixture', quota: 3750000 };
        const success = data => json({ success: true, data });
        if (path === '/api/status' && request.method === 'GET') {
          assert.equal(request.headers.authorization, undefined);
          return success({ checkin_enabled: true, quota_per_unit: 250000 });
        }
        if (path === '/v1/models') {
          assert.equal(authorization, key(1));
          assert.equal(request.headers.cookie, undefined);
          return json({ data: state.twelveModels ?? [{ id: 'gpt-6.1-sol' }, { id: 'gpt-6.3-astra' }] });
        }
        if (path === '/v1/responses') {
          assert.equal(authorization, key(1));
          assert.equal(request.headers.cookie, undefined);
          response.setHeader('content-type', 'text/event-stream');
          response.end('event: response.completed\ndata: {"type":"response.completed","response":{"output":[],"status":"completed"}}\n\n');
          return;
        }
        if (path === '/api/user/auth/refresh' && request.method === 'POST') {
          state.refreshPosts++;
          assert.equal(request.headers.origin, source);
          assert.equal(request.headers.cookie, `new_api_refresh=${refresh}`);
          const now = Math.floor(Date.now() / 1000);
          state.accessExpires = now + 900;
          response.setHeader('set-cookie', `new_api_refresh=${nextRefresh}; Path=/api/user/auth; HttpOnly; Secure`);
          return success({ user, access_token: renewed, access_expires_at: state.accessExpires,
            session: { expires_at: now + 30 * 86400 } });
        }
        assert.ok([renewed, token(1)].includes(request.headers.authorization));
        assert.equal(request.headers.cookie, undefined);
        if (path === '/api/user/self' && request.method === 'GET') return success(user);
        if (path === '/api/user/checkin' && request.method === 'GET') {
          return success({ enabled: true, today_checked_in: state.twelveChecked, records: [] });
        }
        if (path === '/api/user/checkin' && request.method === 'POST') {
          state.claimPosts++;
          state.twelveChecked = true;
          return success({ amount_awarded: 12000 });
        }
        return json({ error: 'Unexpected 12ZX fixture endpoint' }, 404);
      }
      if (source === 'https://jarvisai.to') {
        if (path === '/api/v1/user/profile' || path.startsWith('/perks/api/')) {
          assert.equal(authorization, renewed);
        }
        if (path === '/v1/models') {
          assert.equal(authorization, key(1));
          return json({ data: [{ id: 'gpt-6.1-sol' }, { id: 'gpt-6.3-astra' }] });
        }
        if (path === '/v1/responses') traffic.at(-1).effort = body.reasoning?.effort;
        if (path === '/perks/api/status' && request.method === 'GET') {
          return json({ user: { id: 1 }, checkin: { today: '20261214', done: state.perksDone, amount: 5 } });
        }
        if (path === '/perks/api/checkin' && request.method === 'POST') {
          state.claimPosts++;
          state.perksDone = true;
          return json({ amount: 5, streak: 2 });
        }
      }
      if (source === 'https://openminds.one') {
        assert.equal(request.headers['x-user-ui-request'], path.startsWith('/api/v1/') ? '1' : undefined);
        if (state.expired && authorization === token(1) && path.startsWith('/api/v1/')) return json({ code: 401 }, 401);
      }
      if (path === '/api/user/self') return json({ success: true, data: { id: 51, username: 'freegg-fixture', quota: 3750000 } });
      if (path === '/api/status') return json({ success: true, data: { checkin_enabled: false, quota_per_unit: 250000 } });
      if (path === '/api/v1/auth/me' || path === '/api/v1/user/profile') {
        return panel({ id: slot, username: `account-${slot}`, email: `account-${slot}@example.test`, balance: 20 + slot });
      }
      if (path === '/api/v1/groups/available') return panel([]);
      if (path.startsWith('/api/v1/usage/')) return panel({ today_actual_cost: 0, total_actual_cost: 0, today_requests: 0, today_tokens: 0 });
      if (path === '/api/v1/auth/refresh') {
        assert.equal(body.refresh_token, refresh);
        state.refreshPosts++;
        return panel({ access_token: renewed, refresh_token: nextRefresh, expires_in: 3600 });
      }
      if (path === '/v1/usage') return json({ balance: 20 + slot, unit: 'USD', usage: {} });
      if (path === '/v1/models') return json({ data: [{ id: 'gpt-6.1-sol' }] });
      if (path === '/v1/responses') {
        assert.equal(authorization, key(1));
        if (source === 'https://ai.chatflowsai.com' && request.headers['x-fixture-cyber'] === '1') {
          return json({ error: { message: '站点出错了，请稍后重试；多次出现请联系管理员' } }, 400);
        }
        if (body.stream) {
          response.setHeader('content-type', 'text/event-stream');
          if (source === 'https://ai.chatflowsai.com' && request.headers['x-fixture-truncated'] === '1') {
            return response.end('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"chatflows-partial"}\n\n');
          }
          if (source === 'https://ai.chatflowsai.com') {
            response.write('event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc_host","call_id":"call_host","name":"smoke_tool","arguments":"{\\\"ok\\\":true}","status":"completed"}}\n\n');
          }
          response.write('event: response.output_text.delta\ndata: {"delta":"host-stream-ok"}\n\n');
          return response.end('event: response.completed\ndata: {"type":"response.completed"}\n\n');
        }
        return json({ id: 'fixture-response', status: 'completed', output: [{ type: 'function_call',
          call_id: 'fixture-call', name: 'smoke_tool', arguments: '{"ok":true}' }] });
      }
      if (path === '/claim/api/status') return json({ enabled: true, claimed_today: claimed.has(slot),
        claimed_amount: claimed.has(slot) ? 5 : 0, available: claimed.has(slot) ? 0 : 5, balance: 20 + slot });
      if (path === '/claim/api/daily') { state.claimPosts++; claimed.add(slot); return json({ amount: 5 }); }
      return json({ error: 'Unexpected local fixture endpoint' }, 404);
    } catch (error) {
      response.statusCode = 500;
      response.end(JSON.stringify({ error: error.message }));
    }
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const suppliers = ['xingchi', 'chatflowsai', 'omniai', 'apifuli', 'apikey-casa', 'qingxiang', 'openminds', 'freegg', 'yonghe', 'jarvisai', 'twelvezx'];
  const hosts = [];
  const logs = [];
  const launch = async (options = {}) => {
    const child = spawn(executable.bun, ['run', '--preload', preload, executable.host], {
      cwd: directory, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, MAGPIE_FIXTURE_ORIGIN: origin },
    });
    let nextId = 0;
    const pending = new Map();
    const host = {
      rpc: (method, params = {}) => new Promise((done, reject) => {
        const id = ++nextId;
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Magpie ${method} timed out`)); }, 15000);
        pending.set(id, { done, reject, timer, stream: method === 'fetch', chunks: [] });
        child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
      }),
      async stop() {
        if (child.exitCode !== null) return;
        child.stdin.end();
        await new Promise(done => child.once('exit', done));
      },
    };
    hosts.push(host);
    child.once('exit', code => {
      for (const waiting of pending.values()) {
        clearTimeout(waiting.timer);
        waiting.reject(new Error(`Magpie host exited: ${code}`));
      }
      pending.clear();
    });
    createInterface({ input: child.stdout }).on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { logs.push(line); return; }
      const waiting = pending.get(message.id);
      if (!waiting) { if (message.event === 'log') logs.push(message.message); return; }
      if (message.event === 'head') { waiting.head = message; return; }
      if (message.event === 'chunk') { waiting.chunks.push(Buffer.from(message.data, 'base64')); return; }
      clearTimeout(waiting.timer);
      pending.delete(message.id);
      if (message.error) waiting.reject(new Error(message.error.message));
      else waiting.done(waiting.stream ? { ...waiting.head, text: Buffer.concat(waiting.chunks).toString() } : message.result);
    });
    child.stderr.on('data', chunk => logs.push(chunk.toString()));
    const initialized = await host.rpc('init', { directory, authPath,
      plugins: [{ spec: pluginPath, target: pluginPath, options: { bufferChatflowsStream: true, ...options } }],
    });
    assert.ok(initialized.plugins.length >= 1);
    for (const plugin of initialized.plugins) assert.equal(plugin.error, undefined, plugin.error);
    return host;
  };
  t.after(async () => {
    await Promise.all(hosts.map(host => host.stop()));
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    await writeFile(join(directory, 'host.log'), logs.join('\n'));
    await writeFile(join(directory, 'traffic.json'), JSON.stringify(traffic, null, 2));
  });

  return { launch, suppliers, traffic, key, token, refresh, renewed, nextRefresh, state, authPath, directory, pluginPath };
}

test('JarvisAI signs in, refreshes the catalog and streams Responses in Magpie', { timeout: 60000 }, async t => {
  const executable = await runtime();
  if (!executable) return t.skip('Set MAGPIE_HOST and MAGPIE_BUN to run the installed Magpie host');
  const { launch, suppliers, traffic, key } = await hostFixture(t, executable);
  const host = await launch();
  const scope = { only: [], ask: ['jarvisai'] };
  const providers = await host.rpc('providers', scope);
  assert.deepEqual(providers.map(provider => provider.id).sort(), [...suppliers].sort());
  const jarvis = providers.find(provider => provider.id === 'jarvisai');
  assert.deepEqual(jarvis.methods.map(method => method.type), ['api', 'oauth']);
  assert.match(jarvis.methods[0].label, /API Key/);
  assert.match(jarvis.methods[1].label, /网页登录/);
  assert.equal(jarvis.usage, true);
  assert.equal(jarvis.checkin, true);
  assert.equal(traffic.length, 0);
  const account = await host.rpc('apiKey', { provider: 'jarvisai', method: 0, inputs: { apiKey: key(1) } });
  assert.equal(account.ok, true, account.error);
  const rows = await host.rpc('providers', { ...scope, refresh: ['jarvisai'] });
  const catalog = rows.find(provider => provider.id === 'jarvisai');
  assert.equal(catalog.signedIn, true);
  assert.equal(catalog.fellBack, false, catalog.listError);
  assert.deepEqual(catalog.models.map(model => model.id).sort(), ['gpt-6.1-sol', 'gpt-6.3-astra']);
  for (const [id, effort] of [['gpt-6.1-sol', 'max'], ['gpt-6.3-astra', 'persistent']]) {
    const model = catalog.models.find(entry => entry.id === id);
    assert.ok(model.variants.includes(effort));
    assert.equal(model.npm, '@ai-sdk/openai');
    assert.equal(model.url, 'https://jarvisai.to/v1');
    const reply = await host.rpc('fetch', {
      provider: catalog.id, account: account.account, model: model.id, npm: model.npm,
      url: `${model.url}/responses`, method: 'POST', headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ model: model.apiId, reasoning: { effort }, input: 'local JarvisAI smoke', stream: true })).toString('base64'),
    });
    assert.equal(reply.status, 200);
    assert.match(reply.text, /host-stream-ok/);
    assert.match(reply.text, /response.completed/);
    assert.equal(traffic.at(-1).effort, effort);
  }
  assert.ok(traffic.every(request => request.source === 'https://jarvisai.to'));
  assert.deepEqual(traffic.map(({ method, path }) => `${method} ${path}`), [
    'GET /v1/models', 'GET /v1/models', 'POST /v1/responses', 'POST /v1/responses',
  ]);
});

test('JarvisAI OAuth renews, shows balance and checks in once across a Magpie restart', { timeout: 60000 }, async t => {
  const executable = await runtime();
  if (!executable) return t.skip('Set MAGPIE_HOST and MAGPIE_BUN to run the installed Magpie host');
  const { launch, traffic, key, token, refresh, renewed, nextRefresh, state, authPath } = await hostFixture(t, executable);
  const account = { provider: 'jarvisai', account: 'jarvisai#web' };
  await writeFile(authPath, JSON.stringify({
    [account.account]: {
      // Inside Magpie's five-minute renewal window, outside the plugin's one-minute fallback.
      type: 'oauth', accountId: '1', access: token(1), refresh, expires: Date.now() + 3 * 60_000,
      metadata: { modelKey: key(1), externalId: '1', identityLabel: 'old label' },
    },
  }));

  const host = await launch();
  const wallet = await host.rpc('usage', account);
  assert.equal(wallet.error, '');
  assert.equal(wallet.balance, '21.00 USD');
  assert.equal(wallet.windows[0].balance, 21);
  assert.equal(wallet.windows[0].unit, 'USD');
  assert.equal(state.refreshPosts, 1);
  assert.equal(state.claimPosts, 0);
  const first = await host.rpc('checkin', account);
  assert.equal(first.outcome, 'claimed', first.message);
  assert.equal(first.credit, 5);
  assert.equal((await host.rpc('checkin', account)).outcome, 'done');
  assert.equal(state.claimPosts, 1);
  await host.stop();

  const saved = JSON.parse(await readFile(authPath, 'utf8'))[account.account];
  assert.equal(saved.type, 'oauth');
  assert.equal(saved.access, renewed);
  assert.equal(saved.refresh, nextRefresh);
  assert.ok(saved.expires > Date.now());
  assert.equal(saved.metadata.externalId, '1');
  assert.equal(saved.metadata.identityLabel, 'account-1');
  assert.equal(saved.metadata.modelKey, key(1));
  assert.equal(saved.metadata.lastCheckinDate, '20261214');
  assert.equal(saved.metadata.pendingCheckinDate, null);

  // A stale site status must not undo the confirmation saved before restart.
  state.perksDone = false;
  const restarted = await launch();
  assert.equal((await restarted.rpc('checkin', account)).outcome, 'done');
  assert.equal((await restarted.rpc('usage', account)).balance, '21.00 USD');
  assert.equal(state.claimPosts, 1);
  assert.equal(state.refreshPosts, 1);
  assert.ok(traffic.every(request => request.source === 'https://jarvisai.to'));
});

test('FreeGG shows read-only check-in status beside the balance and reloads it after a Magpie restart', { timeout: 60000 }, async t => {
  const executable = await runtime();
  if (!executable) return t.skip('Set MAGPIE_HOST and MAGPIE_BUN to run the installed Magpie host');
  const { launch, traffic, token, refresh, state, authPath } = await hostFixture(t, executable);
  const account = { provider: 'freegg', account: 'freegg#web' };
  const site = { enabled: false, refresh, access: null };
  state.freegg = site;
  await writeFile(authPath, JSON.stringify({
    [account.account]: {
      type: 'oauth', accountId: '51', access: token(1), refresh, expires: Date.now() + 3600000,
      metadata: { externalId: '51', lastQuota: 3500000 },
    },
  }));

  const verify = async (host, outcome, display) => {
    const start = traffic.length;
    const wallet = await host.rpc('usage', account);
    assert.equal(wallet.error, '');
    assert.equal(wallet.balance, '15.00 USD');
    assert.equal(wallet.windows.find(window => window.name === '账户余额')?.balance, 15);
    const daily = wallet.windows.find(window => window.name === '每日签到');
    assert.equal(daily?.aside, true);
    assert.match(daily.display, display);
    const checkin = await host.rpc('checkin', account);
    assert.equal(checkin.outcome, outcome, checkin.message);
    assert.equal(checkin.message, daily.display);
    assert.equal(checkin.credit, 0);
    const reads = traffic.slice(start).filter(request => request.path === '/api/user/checkin');
    assert.deepEqual(reads.map(request => request.method), site.enabled ? ['GET', 'GET'] : []);
  };

  const host = await launch();
  await verify(host, 'inactive', /^标准签到未开放；每日自动补贴状态无法确认$/);
  site.enabled = true;
  site.checked = true;
  await verify(host, 'done', /^今日已签到$/);
  await host.stop();
  const saved = JSON.parse(await readFile(authPath, 'utf8'))[account.account];
  assert.notEqual(saved.refresh, refresh);
  assert.equal(saved.refresh, site.refresh);
  assert.equal(saved.access, site.access);
  assert.equal(saved.metadata.externalId, '51');
  assert.ok(saved.expires > Date.now() && saved.expires < Date.now() + 20 * 60_000);
  assert.ok(Math.abs(saved.expires - site.accessExpires * 1000) < 1000);

  site.checked = false;
  const restarted = await launch();
  await verify(restarted, 'action_required', /^今日未签到.*网站完成签到/);
  delete site.checked;
  await verify(restarted, 'action_required', /^无法确认/);
  site.checkinError = true;
  await verify(restarted, 'action_required', /^无法确认/);
  assert.ok(traffic.every(request => request.source === 'https://freegg.app'));
  assert.deepEqual([...new Set(traffic.map(({ method, path }) => `${method} ${path}`))].sort(), [
    'GET /api/status', 'GET /api/token/', 'GET /api/user/checkin', 'GET /api/user/self', 'POST /api/user/auth/refresh',
  ]);
});

test('FreeGG host keeps a fresh GitHub session without spending its refresh cookie', { timeout: 60000 }, async t => {
  const executable = await runtime();
  if (!executable) return t.skip('Set MAGPIE_HOST and MAGPIE_BUN to run the installed Magpie host');
  const { launch, traffic, token, refresh, state, authPath } = await hostFixture(t, executable);
  const account = { provider: 'freegg', account: 'freegg#fresh' };
  const site = { enabled: true, checked: true, refresh, access: token(1) };
  state.freegg = site;
  await writeFile(authPath, JSON.stringify({
    [account.account]: {
      type: 'oauth', accountId: '51', access: site.access, refresh,
      // Even a legacy 30-day expiry must not force a refresh while the access token still works.
      expires: Date.now() + 30 * 24 * 3600_000,
      metadata: { externalId: '51' },
    },
  }));

  const host = await launch();
  const wallet = await host.rpc('usage', account);
  assert.equal(wallet.error, '');
  assert.equal(wallet.balance, '15.00 USD');
  assert.equal(wallet.windows.find(window => window.name === '每日签到')?.display, '今日已签到');
  const checkin = await host.rpc('checkin', account);
  assert.equal(checkin.outcome, 'done');
  assert.equal(checkin.message, '今日已签到');
  assert.equal(checkin.credit, 0);
  assert.equal(state.refreshPosts, 0);
  assert.ok(traffic.every(request => request.source === 'https://freegg.app'));
  assert.equal(traffic.some(request => request.path === '/api/user/auth/refresh'), false);
});

test('FreeGG host persists each rotating cookie through access expiry and restart', { timeout: 60000 }, async t => {
  const executable = await runtime();
  if (!executable) return t.skip('Set MAGPIE_HOST and MAGPIE_BUN to run the installed Magpie host');
  const { launch, traffic, token, refresh, state, authPath } = await hostFixture(t, executable);
  const account = { provider: 'freegg', account: 'freegg#rotation' };
  const site = { enabled: true, checked: true, refresh, access: token(1) };
  state.freegg = site;
  await writeFile(authPath, JSON.stringify({
    [account.account]: {
      type: 'oauth', accountId: '51', access: site.access, refresh, expires: Date.now() + 900_000,
      metadata: { externalId: '51' },
    },
  }));
  const host = await launch();
  assert.equal((await host.rpc('usage', account)).balance, '15.00 USD');
  assert.equal(state.refreshPosts, 0);

  // Simulate the first short-lived access token expiring at the supplier.
  site.access = null;
  const renewed = await host.rpc('usage', account);
  assert.equal(renewed.error, '');
  assert.equal(renewed.balance, '15.00 USD');
  assert.equal(state.refreshPosts, 1);
  await host.stop();
  const saved = JSON.parse(await readFile(authPath, 'utf8'))[account.account];
  assert.equal(saved.refresh, site.refresh);
  assert.notEqual(saved.refresh, refresh);
  assert.equal(saved.access, site.access);

  // Restart with the saved rotating cookie when that next access token is due.
  site.access = null;
  await writeFile(authPath, JSON.stringify({ [account.account]: { ...saved, expires: Date.now() - 1 } }));
  const restarted = await launch();
  const wallet = await restarted.rpc('usage', account);
  assert.equal(wallet.error, '');
  assert.equal(wallet.balance, '15.00 USD');
  assert.equal(state.refreshPosts, 2);
  assert.equal((await restarted.rpc('checkin', account)).outcome, 'done');
  assert.equal(state.refreshPosts, 2);
  await restarted.stop();
  const restored = JSON.parse(await readFile(authPath, 'utf8'))[account.account];
  assert.equal(restored.refresh, site.refresh);
  assert.notEqual(restored.refresh, saved.refresh);
  assert.equal(restored.access, site.access);
  assert.equal(restored.expires, site.accessExpires * 1000);
  assert.equal(restored.metadata.externalId, '51');
  assert.ok(traffic.every(request => request.source === 'https://freegg.app'));
  assert.ok(traffic.filter(request => request.method === 'POST').every(request => request.path === '/api/user/auth/refresh'));
});

test('12ZX registers model and balance support, renews once and keeps check-in across restart', { timeout: 60000 }, async t => {
  const executable = await runtime();
  if (!executable) return t.skip('Set MAGPIE_HOST and MAGPIE_BUN to run the installed Magpie host');
  const { launch, suppliers, traffic, token, refresh, renewed, nextRefresh, state, authPath } = await hostFixture(t, executable);
  const account = { provider: 'twelvezx', account: 'twelvezx#web' };
  await writeFile(authPath, JSON.stringify({
    [account.account]: {
      type: 'oauth', accountId: '12', access: token(1), refresh, expires: Date.now() + 3 * 60_000,
      metadata: { externalId: '12', identityLabel: 'old label' },
    },
  }));
  const host = await launch();
  const providers = await host.rpc('providers', { only: [], ask: ['twelvezx'] });
  assert.deepEqual(providers.map(provider => provider.id).sort(), [...suppliers].sort());
  const twelve = providers.find(provider => provider.id === 'twelvezx');
  assert.deepEqual(twelve.methods.map(method => method.type), ['oauth', 'api']);
  assert.match(twelve.methods[0].label, /网页登录/);
  assert.equal(twelve.checkin, true);
  assert.equal(twelve.usage, true);
  assert.deepEqual(twelve.models, []);

  const wallet = await host.rpc('usage', account);
  assert.equal(wallet.error, '');
  assert.equal(wallet.balance, '15.00 USD');
  assert.equal(state.claimPosts, 0);

  const first = await host.rpc('checkin', account);
  assert.equal(first.outcome, 'claimed', first.message);
  assert.match(first.message, /12000 额度单位/);
  assert.equal((await host.rpc('checkin', account)).outcome, 'done');
  assert.equal(state.claimPosts, 1);
  await host.stop();

  const saved = JSON.parse(await readFile(authPath, 'utf8'))[account.account];
  assert.equal(saved.access, renewed);
  assert.equal(saved.refresh, nextRefresh);
  assert.equal(saved.expires, state.accessExpires * 1000);
  assert.equal(saved.metadata.externalId, '12');
  assert.equal(saved.metadata.identityLabel, 'twelve-fixture');
  assert.match(saved.metadata.lastCheckinDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(saved.metadata.pendingCheckinDate, null);

  const restarted = await launch();
  const again = await restarted.rpc('checkin', account);
  assert.equal(again.outcome, 'done', again.message);
  // A stale site status must not trigger another claim or a false success.
  state.twelveChecked = false;
  const stale = await restarted.rpc('checkin', account);
  assert.equal(stale.outcome, 'failed', stale.message);
  assert.match(stale.message, /尚未确认.*未提交/);
  assert.equal(state.refreshPosts, 1);
  assert.equal(state.claimPosts, 1);
  assert.ok(traffic.every(request => request.source === 'https://api.12zx.net'));
  assert.deepEqual([...new Set(traffic.map(({ method, path }) => `${method} ${path}`))].sort(), [
    'GET /api/status', 'GET /api/user/checkin', 'GET /api/user/self',
    'POST /api/user/auth/refresh', 'POST /api/user/checkin',
  ]);
});

test('12ZX host loads paired model keys and keeps them separate from web balance credentials', { timeout: 60000 }, async t => {
  const executable = await runtime();
  if (!executable) return t.skip('Set MAGPIE_HOST and MAGPIE_BUN to run the installed Magpie host');
  const { launch, key, token, state, authPath } = await hostFixture(t, executable);
  const account = { provider: 'twelvezx', account: 'twelvezx#paired' };
  await writeFile(authPath, JSON.stringify({ [account.account]: {
    type: 'oauth', accountId: '12', access: token(1), refresh: '', expires: 0,
    metadata: { modelKey: key(1), externalId: '12', identityLabel: 'twelve-fixture' },
  } }));
  const host = await launch();
  const catalog = (await host.rpc('providers', { only: [], ask: ['twelvezx'], refresh: ['twelvezx'] }))
    .find(provider => provider.id === 'twelvezx');
  assert.equal(catalog.fellBack, false, catalog.listError);
  assert.deepEqual(catalog.models.map(model => model.id).sort(), ['gpt-6.1-sol', 'gpt-6.3-astra']);
  const model = catalog.models.find(entry => entry.id === 'gpt-6.3-astra');
  assert.ok(model.variants.includes('persistent'));
  assert.equal(model.url, 'https://api.12zx.net/v1');
  const response = await host.rpc('fetch', {
    ...account, model: model.id, npm: model.npm,
    url: `${model.url}/responses`, method: 'POST', headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ model: model.apiId, input: 'local fixture', stream: true })).toString('base64'),
  });
  assert.equal(response.status, 200);
  assert.match(response.text, /response.completed/);
  assert.equal((await host.rpc('usage', account)).balance, '15.00 USD');
  assert.equal(state.claimPosts, 0);
});

test('12ZX API-key-only accounts discover catalog and call model API without becoming balance credentials', { timeout: 60000 }, async t => {
  const executable = await runtime();
  if (!executable) return t.skip('Set MAGPIE_HOST and MAGPIE_BUN to run the installed Magpie host');
  const { launch, key, state } = await hostFixture(t, executable);
  const host = await launch();
  const signedIn = await host.rpc('apiKey', {
    provider: 'twelvezx', method: 1, inputs: { apiKey: key(1) },
  });
  assert.equal(signedIn.ok, true, signedIn.error);
  const catalog = (await host.rpc('providers', { only: [], ask: ['twelvezx'], refresh: ['twelvezx'] }))
    .find(provider => provider.id === 'twelvezx');
  assert.equal(catalog.fellBack, false, catalog.listError);
  assert.deepEqual(catalog.models.map(model => model.id).sort(), ['gpt-6.1-sol', 'gpt-6.3-astra']);
  assert.equal(state.claimPosts, 0);
});

for (const { label, options, initial, added } of [
  {
    label: 'defaults to 400k for every model', options: {},
    initial: { 'gpt-6.3-astra': 400000, 'gpt-6.1-sol': 400000 }, added: 400000,
  },
  {
    label: 'applies a 600k override to existing and newly discovered models', options: { twelvezxContext: 600000 },
    initial: { 'gpt-6.3-astra': 600000, 'gpt-6.1-sol': 600000 }, added: 600000,
  },
  {
    label: 'preserves upstream limits and the 128k fallback when set to zero', options: { twelvezxContext: 0 },
    initial: { 'gpt-6.3-astra': 128000, 'gpt-6.1-sol': 512000 }, added: 96000,
  },
]) {
  test(`12ZX catalog context ${label}`, { timeout: 60000 }, async t => {
    const executable = await runtime();
    if (!executable) return t.skip('Set MAGPIE_HOST and MAGPIE_BUN to run the installed Magpie host');
    const { launch, key, authPath, state, traffic } = await hostFixture(t, executable);
    await writeFile(authPath, JSON.stringify({ 'twelvezx#catalog': { type: 'api', key: key(1) } }));
    state.twelveModels = [{ id: 'gpt-6.3-astra' }, { id: 'gpt-6.1-sol', context_length: 512000 }];
    const host = await launch(options);
    const refresh = async () => {
      const rows = await host.rpc('providers', { only: [], ask: ['twelvezx'], refresh: ['twelvezx'] });
      const catalog = rows.find(provider => provider.id === 'twelvezx');
      assert.equal(catalog.fellBack, false, catalog.listError);
      return Object.fromEntries(catalog.models.map(({ id, context }) => [id, context]));
    };

    assert.deepEqual(await refresh(), initial);
    state.twelveModels.push({ id: 'new-model', context_window: 96000 });
    assert.deepEqual(await refresh(), { ...initial, 'new-model': added });
    const getModels = { method: 'GET', path: '/v1/models', source: 'https://api.12zx.net', slot: 1 };
    assert.deepEqual(traffic, [getModels, getModels]);
  });
}

test('12ZX keeps an access-only web account for check-in while its token is active', { timeout: 60000 }, async t => {
  const executable = await runtime();
  if (!executable) return t.skip('Set MAGPIE_HOST and MAGPIE_BUN to run the installed Magpie host');
  const { launch, token, state, authPath } = await hostFixture(t, executable);
  const account = { provider: 'twelvezx', account: 'twelvezx#web' };
  await writeFile(authPath, JSON.stringify({
    [account.account]: {
      type: 'oauth', accountId: '12', access: token(1), refresh: '', expires: 0,
      metadata: { externalId: '12', identityLabel: 'twelve-fixture' },
    },
  }));
  const host = await launch();

  const result = await host.rpc('checkin', account);
  assert.equal(result.outcome, 'claimed', result.message);
  assert.match(result.message, /12000 额度单位/);
  assert.equal((await host.rpc('checkin', account)).outcome, 'done');
  assert.equal(state.refreshPosts, 0);
  assert.equal(state.claimPosts, 1);
  await host.stop();

  const saved = JSON.parse(await readFile(authPath, 'utf8'))[account.account];
  assert.equal(saved.type, 'oauth');
  assert.equal(saved.access, token(1));
  assert.equal(saved.refresh, '');
  assert.equal(saved.expires, 0);
  assert.equal(saved.metadata.externalId, '12');
  assert.match(saved.metadata.lastCheckinDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(saved.metadata.pendingCheckinDate, null);

  // Re-login replaces the host metadata; an uncertain/stale site state must
  // still not permit a second submission for this stable website account.
  await writeFile(authPath, JSON.stringify({
    [account.account]: {
      type: 'oauth', accountId: '12', access: token(1), refresh: '', expires: 0,
      metadata: { externalId: '12', identityLabel: 'twelve-fixture' },
    },
  }));
  state.twelveChecked = false;
  const restarted = await launch();
  const stale = await restarted.rpc('checkin', account);
  assert.equal(stale.outcome, 'failed', stale.message);
  assert.match(stale.message, /不会再次提交/);
  assert.equal(state.claimPosts, 1);
  assert.equal(state.refreshPosts, 0);
});

test('Magpie loads all eleven providers and persists API accounts through models, claims and restart', { timeout: 60000 }, async t => {
  const executable = await runtime();
  if (!executable) return t.skip('Set MAGPIE_HOST and MAGPIE_BUN to run the installed Magpie host');
  const { launch, suppliers, traffic, key, token, refresh, renewed, nextRefresh, state, authPath, directory, pluginPath } =
    await hostFixture(t, executable);
  const host = await launch();
  const providers = await host.rpc('providers');
  assert.deepEqual(providers.map(provider => provider.id).sort(), [...suppliers].sort());
  const chatflows = providers.find(provider => provider.id === 'chatflowsai');
  const chatflowsKeyMethod = chatflows.methods.findIndex(method => method.label.includes('API key'));
  const chatflowsAccount = await host.rpc('apiKey', {
    provider: 'chatflowsai', method: chatflowsKeyMethod, inputs: { apiKey: key(1) },
  });
  assert.equal(chatflowsAccount.ok, true, chatflowsAccount.error);
  const fetchChatflows = truncated => host.rpc('fetch', {
    provider: 'chatflowsai', account: chatflowsAccount.account, model: 'gpt-6.1-sol', npm: '@ai-sdk/openai',
    url: 'https://ai.chatflowsai.com/v1/responses', method: 'POST',
    headers: { 'content-type': 'application/json', 'x-fixture-truncated': truncated ? '1' : '0' },
    body: Buffer.from(JSON.stringify({ model: 'gpt-6.1-sol', input: 'chatflows host smoke', stream: true })).toString('base64'),
  });
  const chatflowsStream = await fetchChatflows(false);
  assert.equal(chatflowsStream.status, 200);
  assert.match(chatflowsStream.text, /"call_id":"call_host"/);
  assert.match(chatflowsStream.text, /response.completed/);
  const beforePartial = traffic.filter(request => request.source === 'https://ai.chatflowsai.com' && request.path === '/v1/responses').length;
  const chatflowsPartial = await fetchChatflows(true);
  assert.equal(chatflowsPartial.status, 200);
  assert.equal(chatflowsPartial.text, 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"chatflows-partial"}\n\n');
  assert.equal(traffic.filter(request => request.source === 'https://ai.chatflowsai.com' && request.path === '/v1/responses').length, beforePartial + 1);
  const beforeCyber = traffic.filter(request => request.path === '/v1/responses').length;
  const chatflowsCyber = await host.rpc('fetch', {
    provider: 'chatflowsai', account: chatflowsAccount.account, model: 'gpt-6.1-sol', npm: '@ai-sdk/openai',
    url: 'https://ai.chatflowsai.com/v1/responses', method: 'POST',
    headers: { 'content-type': 'application/json', 'x-fixture-cyber': '1' },
    body: Buffer.from(JSON.stringify({ model: 'gpt-6.1-sol', input: 'local cyber fixture', stream: true })).toString('base64'),
  });
  const cyberError = JSON.parse(chatflowsCyber.text).error;
  assert.equal(cyberError.err_type, 'cyber_policy');
  assert.equal(cyberError.type, 'cyber_policy');
  assert.equal(cyberError.code, 'cyber_policy');
  assert.doesNotMatch(cyberError.message, /重试|retry/i);
  assert.equal(traffic.filter(request => request.path === '/v1/responses').length, beforeCyber + 1);
  const freegg = providers.find(provider => provider.id === 'freegg');
  const sessionMethod = freegg.methods.findIndex(method => method.label.includes('只读令牌'));
  const freeggAccount = await host.rpc('apiKey', { provider: 'freegg', method: sessionMethod, inputs: { accessToken: token('freegg') } });
  assert.equal(freeggAccount.ok, true, freeggAccount.error);
  const wallet = await host.rpc('usage', { provider: 'freegg', account: freeggAccount.account });
  assert.equal(wallet.error, '');
  assert.equal(wallet.balance, '15.00 USD');
  assert.equal((await host.rpc('checkin', { provider: 'freegg', account: freeggAccount.account })).outcome, 'ineligible');
  const freeggKeyMethod = freegg.methods.findIndex(method => method.label.includes('模型 API Key'));
  assert.equal((await host.rpc('apiKey', { provider: 'freegg', method: freeggKeyMethod, inputs: { apiKey: key('freegg') } })).ok, true);

  const openminds = providers.find(provider => provider.id === 'openminds');
  const webMethod = openminds.methods.findIndex(method => method.label.includes('网页令牌'));
  const accounts = [];
  for (const slot of [1, 2]) {
    const result = await host.rpc('apiKey', { provider: 'openminds', method: webMethod, inputs: {
      accessToken: token(slot), refreshToken: refresh, apiKey: key(slot),
    } });
    assert.equal(result.ok, true, result.error);
    accounts.push(result.account);
  }
  assert.notEqual(accounts[0], accounts[1]);
  const catalog = (await host.rpc('providers')).find(provider => provider.id === 'openminds');
  assert.ok(catalog.models.some(model => (typeof model === 'string' ? model : model.id) === 'gpt-6.1-sol'));
  const fetchModel = stream => host.rpc('fetch', {
    provider: 'openminds', account: accounts[0], model: 'gpt-6.1-sol', npm: '@ai-sdk/openai',
    url: 'https://openminds.one/v1/responses', method: 'POST', headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ model: 'gpt-6.1-sol', input: 'local smoke', stream,
      tools: [{ type: 'function', name: 'smoke_tool', parameters: { type: 'object', properties: {} } }],
      tool_choice: { type: 'function', name: 'smoke_tool' },
    })).toString('base64'),
  });
  const response = await fetchModel(false);
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.text).output[0].name, 'smoke_tool');
  const stream = await fetchModel(true);
  assert.equal(stream.status, 200);
  assert.match(stream.text, /host-stream-ok/);
  assert.match(stream.text, /response.completed/);
  assert.equal((await host.rpc('usage', { provider: 'openminds', account: accounts[0] })).balance, '21.00 USD');
  const first = await host.rpc('checkin', { provider: 'openminds', account: accounts[0] });
  assert.equal(first.outcome, 'claimed');
  assert.equal(first.credit, 5);
  assert.equal((await host.rpc('checkin', { provider: 'openminds', account: accounts[0] })).outcome, 'done');
  assert.equal(state.claimPosts, 1);
  await host.stop();
  const saved = JSON.parse(await readFile(authPath, 'utf8'));
  assert.equal(saved[accounts[0]].key, key(1));
  assert.equal(saved[accounts[1]].metadata.accessToken, token(2));
  assert.equal(saved[freeggAccount.account].panelToken, token('freegg'));
  state.expired = true;
  const restarted = await launch();
  assert.equal((await restarted.rpc('checkin', { provider: 'openminds', account: accounts[0] })).outcome, 'done');
  await restarted.stop();
  const restored = JSON.parse(await readFile(authPath, 'utf8'));
  assert.equal(restored[accounts[0]].key, key(1));
  assert.equal(restored[accounts[0]].metadata.accessToken, renewed);
  assert.equal(restored[accounts[0]].metadata.refreshToken, nextRefresh);
  assert.equal(restored[accounts[1]].metadata.accessToken, token(2));
  const { refreshPosts, claimPosts } = state;
  assert.equal(refreshPosts, 1);
  assert.equal(claimPosts, 1);
  await writeFile(join(directory, 'result.json'), JSON.stringify({
    passed: true, plugin: pluginPath, host: executable.host, bun: executable.bun,
    providers: suppliers, claimPosts, refreshPosts,
    verified: ['eleven provider registration', 'ChatflowsAI tools and incomplete SSE with obsolete buffering enabled',
      'ChatflowsAI cyber_policy survives host RPC without retry instructions or repeated upstream requests',
      'FreeGG wallet and model key', 'OpenMinds legacy API accounts',
      'live model catalog', 'Responses tools and SSE', 'isolated accounts', 'claim once', 'restart and refresh persistence'],
  }, null, 2));
});
