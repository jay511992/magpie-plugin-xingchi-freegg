import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';

const directory = process.env.MAGPIE_PLUGIN_UNDER_TEST ?? fileURLToPath(new URL('../', import.meta.url));
const plugins = await import(pathToFileURL(join(directory, 'index.mjs')).href);
const TOKEN = 'apifuli-panel-fixture-' + 's'.repeat(24);
const API_KEY = 'apifuli-model-fixture-' + 'k'.repeat(24);
const nativeFetch = globalThis.fetch;

function panel(response, data, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ code: status >= 400 ? status : 0, message: status >= 400 ? 'error' : 'success', data }));
}

async function fixture(t, initial = {}) {
  const state = {
    enabled: true,
    checked: false,
    reward: 30,
    streak: 12,
    requests: [],
    posts: 0,
    retries: 0,
    statusMode: 'json',
    postMode: 'confirm',
    statusDelayMs: 0,
    confirmFailure: false,
    ...initial,
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const path = url.pathname;
    state.requests.push({ method: request.method, path, search: url.search });
    if (path === '/api/v1/redeem/checkin' && request.method === 'GET') {
      if (state.statusDelayMs) await new Promise(resolve => setTimeout(resolve, state.statusDelayMs));
      if (state.confirmFailure && state.checked) {
        response.writeHead(503, { 'content-type': 'application/json' });
        return response.end(JSON.stringify({ code: 503, message: 'temporarily unavailable' }));
      }
      if (state.statusMode === 'html') {
        response.writeHead(200, { 'content-type': 'text/html' });
        return response.end('<!doctype html><html><body>Just a moment</body></html>');
      }
      if (state.statusMode === 'successFalse') {
        response.writeHead(200, { 'content-type': 'application/json' });
        return response.end(JSON.stringify({ success: false, message: 'temporarily unavailable' }));
      }
      if (state.statusMode === 'missingChecked') {
        return panel(response, { enabled: true, reward: state.reward });
      }
      if (state.statusMode === 'missingEnabled') {
        return panel(response, { checked_in: false, reward: state.reward });
      }
      return panel(response, {
        enabled: state.enabled,
        checked_in: state.checked,
        reward: state.reward,
        consecutive_days: state.streak,
        date: '2026-12-18',
        rewards: [20, 30, 40, 50, 60],
        history: {
          items: state.checked ? [{
            date: '2026-12-18',
            reward: state.reward,
            created_at: '2026-12-18T08:30:46+08:00',
            streak_day: 2,
          }] : [],
          total: state.checked ? 1 : 0,
        },
      });
    }
    if (path === '/api/v1/redeem/checkin' && request.method === 'POST') {
      state.posts++;
      if (state.postMode === 'html') {
        response.writeHead(200, { 'content-type': 'text/html' });
        return response.end('<!doctype html><html><body>Just a moment</body></html>');
      }
      if (state.postMode === 'noopSuccess') {
        return panel(response, { reward: 50, checked_in: false });
      }
      if (state.postMode === 'lost') {
        state.checked = true;
        response.destroy();
        return;
      }
      if (state.postMode === 'redirect') {
        state.checked = true;
        response.writeHead(307, { location: '/api/v1/redeem/checkin-retry' });
        return response.end();
      }
      state.checked = true;
      if (state.postMode === 'confirmWithDifferentReward') {
        return panel(response, { reward: 50, consecutive_days: state.streak });
      }
      return panel(response, { reward: state.reward, consecutive_days: state.streak });
    }
    if (path === '/api/v1/redeem/checkin-retry') {
      state.retries++;
      state.posts++;
      return panel(response, { reward: state.reward });
    }
    if (path === '/api/v1/user/profile') {
      return panel(response, { id: 7, email: 'fixture@example.test', balance: 20.99 });
    }
    if (path === '/api/v1/usage/dashboard/stats' || path === '/api/v1/usage/stats') {
      return panel(response, {
        today_requests: 0,
        today_actual_cost: 0,
        total_requests: 0,
        total_actual_cost: 0,
        today_tokens: 0,
      });
    }
    if (path === '/v1/usage') {
      response.writeHead(200, { 'content-type': 'application/json' });
      return response.end(JSON.stringify({ balance: 20.99, unit: 'USD', usage: { today: {} } }));
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: `Unexpected fixture request: ${request.method} ${path}` }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  globalThis.fetch = (input, init) => {
    const request = new Request(input, init);
    const source = new URL(request.url);
    if (source.origin !== 'https://apifuli.com') {
      throw new Error(`Unexpected live request in Apifuli fixture: ${source.origin}`);
    }
    const local = new URL(origin);
    local.pathname = source.pathname;
    local.search = source.search;
    return nativeFetch(new Request(local, request), {
      signal: request.signal,
      redirect: request.redirect,
    });
  };
  const workspace = await mkdtemp(join(tmpdir(), 'magpie-apifuli-'));
  const plugin = await plugins.ApifuliPlugin({ directory: workspace }, {});
  const auth = {
    type: 'api',
    key: API_KEY,
    accountId: 'fixture@example.test',
    metadata: { email: 'fixture@example.test', accessToken: TOKEN },
  };
  t.after(async () => {
    globalThis.fetch = nativeFetch;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(workspace, { recursive: true, force: true });
  });
  return { plugin, auth, state };
}

test('Apifuli reads an already-completed check-in without posting', async t => {
  const f = await fixture(t, { checked: true });
  const result = await f.plugin.auth.checkin(async () => f.auth);
  assert.equal(result.outcome, 'done');
  assert.equal(f.state.posts, 0);
  assert.match(result.message, /今天已签到.*连续 12 天/);
});

test('Apifuli rejects an HTML status response without submitting a check-in', async t => {
  const f = await fixture(t, { statusMode: 'html' });
  const result = await f.plugin.auth.checkin(async () => f.auth);
  assert.equal(result.outcome, 'failed');
  assert.equal(f.state.posts, 0);
  assert.match(result.message, /签到状态/);
});

test('Apifuli rejects an HTTP 200 JSON error and incomplete check-in status', async t => {
  for (const statusMode of ['successFalse', 'missingChecked', 'missingEnabled']) {
    const f = await fixture(t, { statusMode });
    const result = await f.plugin.auth.checkin(async () => f.auth);
    assert.equal(result.outcome, 'failed', statusMode);
    assert.equal(f.state.posts, 0, statusMode);
  }
});

test('Apifuli never reports a reward when the POST returns HTML or a no-op success', async t => {
  for (const postMode of ['html', 'noopSuccess']) {
    const f = await fixture(t, { postMode });
    const result = await f.plugin.auth.checkin(async () => f.auth);
    assert.equal(result.outcome, 'failed', postMode);
    assert.equal(result.credit, undefined, postMode);
    assert.equal(f.state.posts, 1, postMode);
    assert.equal(f.state.checked, false, postMode);
  }
});

test('Apifuli requires a follow-up confirmed check-in and uses its reward', async t => {
  const f = await fixture(t, { postMode: 'confirmWithDifferentReward' });
  const result = await f.plugin.auth.checkin(async () => f.auth);
  assert.equal(result.outcome, 'claimed');
  assert.equal(result.credit, 30);
  assert.equal(result.streak, 12);
  assert.equal(result.message, '签到成功，获得 ¥30 余额');
  assert.equal(f.state.posts, 1);
  assert.deepEqual(
    f.state.requests.filter(request => request.path === '/api/v1/redeem/checkin').map(request => request.method),
    ['GET', 'POST', 'GET'],
  );
});

test('Apifuli confirms a lost POST response without submitting twice', async t => {
  const f = await fixture(t, { postMode: 'lost' });
  const result = await f.plugin.auth.checkin(async () => f.auth);
  assert.equal(result.outcome, 'claimed');
  assert.equal(result.credit, 30);
  assert.equal(f.state.posts, 1);
  assert.equal(f.state.retries, 0);
  assert.deepEqual(
    f.state.requests.filter(request => request.path === '/api/v1/redeem/checkin').map(request => request.method),
    ['GET', 'POST', 'GET'],
  );
});

test('Apifuli does not follow a redirect from the check-in POST', async t => {
  const f = await fixture(t, { postMode: 'redirect' });
  const result = await f.plugin.auth.checkin(async () => f.auth);
  assert.equal(result.outcome, 'claimed');
  assert.equal(result.credit, 30);
  assert.equal(f.state.posts, 1);
  assert.equal(f.state.retries, 0);
});

test('Apifuli does not report success when the confirmation read fails', async t => {
  const f = await fixture(t, { confirmFailure: true });
  const result = await f.plugin.auth.checkin(async () => f.auth);
  assert.equal(result.outcome, 'failed');
  assert.equal(result.credit, undefined);
  assert.equal(f.state.posts, 1);
});

test('Apifuli keeps the daily window when the status endpoint exceeds the generic three-second timeout', { timeout: 15000 }, async t => {
  const f = await fixture(t, { checked: true, statusDelayMs: 3300 });
  const wallet = await f.plugin.auth.usage(async () => f.auth);
  const daily = wallet.windows.find(window => window.name === '每日签到');
  assert.equal(daily?.display, '今日已签到 · 连续 12 天');
});

test('Apifuli shows an unconfirmed daily window instead of hiding it when status is not JSON', async t => {
  const f = await fixture(t, { statusMode: 'html' });
  const wallet = await f.plugin.auth.usage(async () => f.auth);
  const daily = wallet.windows.find(window => window.name === '每日签到');
  assert.match(daily?.display ?? '', /无法确认/);
  assert.equal(wallet.windows.some(window => window.name === '每日签到' && /已签到/.test(window.display)), false);
});
