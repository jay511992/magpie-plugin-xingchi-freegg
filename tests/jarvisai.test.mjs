import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as plugins from '../index.mjs';
import { createJarvisAIPlugin } from '../jarvisai.mjs';

const API_KEY = `fixture-jarvisai-${'k'.repeat(32)}`;
const API_BASE = 'https://jarvisai.to/v1';

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function fixture(options = {}) {
  const state = { requests: [], ...options };
  const fetchImpl = async (target, init = {}) => {
    const request = target instanceof Request ? target : new Request(target, init);
    const url = new URL(request.url);
    const body = await request.clone().text();
    state.requests.push({
      method: request.method,
      url: request.url,
      path: url.pathname,
      headers: Object.fromEntries(request.headers.entries()),
      body,
      redirect: init.redirect ?? request.redirect,
    });
    if (state.modelStatus) return json({ error: { message: 'fixture model access denied' } }, state.modelStatus);
    if (url.pathname === '/v1/models') {
      return json({ data: [
        { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol' },
        { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' },
        { id: 'gpt-6-astra', name: 'GPT-6 Astra' },
      ] });
    }
    if (url.pathname === '/v1/responses') {
      return new Response('event: response.output_text.delta\ndata: {"delta":"fixture-ok"}\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    return json({ error: 'unexpected fixture endpoint' }, 404);
  };
  return { state, fetchImpl };
}

test('JarvisAI is an independently exported Magpie provider', async () => {
  assert.equal(typeof plugins.JarvisAIPlugin, 'function');
  const plugin = await plugins.JarvisAIPlugin({ directory: process.cwd() }, {});
  assert.equal(plugin.provider.id, 'jarvisai');
  assert.equal(plugin.auth.provider, 'jarvisai');
  assert.deepEqual(plugin.auth.methods.map(method => method.id), ['key']);
  assert.equal(typeof plugin.auth.usage, 'undefined');
  assert.equal(typeof plugin.auth.checkin, 'undefined');
});

test('JarvisAI API Key login verifies the live model catalog and lists available models', async () => {
  const f = fixture();
  const plugin = await createJarvisAIPlugin({}, {}, { fetchImpl: f.fetchImpl });
  const method = plugin.auth.methods[0];
  const account = await method.authorize({ apiKey: API_KEY });

  assert.equal(account.type, 'success');
  assert.equal(account.key, API_KEY);
  assert.deepEqual(f.state.requests.map(request => request.path), ['/v1/models']);
  assert.equal(f.state.requests[0].headers.authorization, `Bearer ${API_KEY}`);
  assert.match(f.state.requests[0].headers['user-agent'], /^codex_cli_rs\//);
  assert.equal(f.state.requests[0].headers.originator, 'codex_cli_rs');
  assert.match(f.state.requests[0].headers['x-codex-window-id'], /^[0-9a-f-]{36}$/i);
  assert.equal(f.state.requests[0].headers['x-codex-window-id'], f.state.requests[0].headers['session-id']);
  assert.equal(f.state.requests[0].redirect, 'error');

  const models = await plugin.provider.models({}, { auth: { type: 'api', key: API_KEY } });
  assert.deepEqual(Object.keys(models), ['gpt-6.1-sol', 'gpt-6.3-astra', 'gpt-6-astra']);
  assert.equal(models['gpt-6.1-sol'].api.url, API_BASE);
  assert.equal(models['gpt-6.1-sol'].api.npm, '@ai-sdk/openai');
  assert.equal(models['gpt-6.1-sol'].limit.context, 270000);
  assert.deepEqual(Object.keys(models['gpt-6.3-astra'].variants), ['low', 'medium', 'high', 'xhigh']);
});

test('JarvisAI model access rejects an invalid key without exposing it in the error', async () => {
  const f = fixture({ modelStatus: 401 });
  const plugin = await createJarvisAIPlugin({}, {}, { fetchImpl: f.fetchImpl });
  const result = await plugin.auth.methods[0].authorize({ apiKey: API_KEY });

  assert.equal(result.type, 'failed');
  assert.doesNotMatch(result.error, new RegExp(API_KEY));
});

test('JarvisAI sends streaming Responses requests with the configured Codex identity', async () => {
  const f = fixture();
  const plugin = await createJarvisAIPlugin({}, { userAgent: 'opencode' }, { fetchImpl: f.fetchImpl });
  const loader = await plugin.auth.loader(async () => ({ type: 'api', key: API_KEY }));
  const response = await loader.fetch(`${API_BASE}/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-key', 'x-api-key': 'wrong-key' },
    body: JSON.stringify({ model: 'gpt-6.1-sol', input: 'fixture prompt', stream: true }),
  });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  assert.match(await response.text(), /fixture-ok/);
  const request = f.state.requests.at(-1);
  assert.equal(request.path, '/v1/responses');
  assert.equal(request.headers.authorization, `Bearer ${API_KEY}`);
  assert.equal(request.headers['x-api-key'], undefined);
  assert.equal(request.headers['user-agent'], 'opencode/1.19.6');
  assert.equal(request.headers.originator, 'codex_cli_rs');
  assert.match(request.headers['x-codex-window-id'], /^[0-9a-f-]{36}$/i);
  assert.equal(request.headers['x-codex-window-id'], request.headers['session-id']);
  assert.equal(request.redirect, 'error');

  const switched = await loader.fetch(`${API_BASE}/responses`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'user-agent': 'codex_cli_rs/0.175.0 (Windows 10.0.19045; x86_64) WindowsTerminal',
      originator: 'codex_cli_rs',
      'x-codex-window-id': '00000000-0000-4000-8000-000000000002',
      'session-id': '00000000-0000-4000-8000-000000000002',
    },
    body: JSON.stringify({ model: 'gpt-6.1-sol', input: 'fixture prompt', stream: true }),
  });
  assert.equal(switched.status, 200);
  const switchedRequest = f.state.requests.at(-1);
  assert.equal(switchedRequest.headers['user-agent'], 'codex_cli_rs/0.175.0 (Windows 10.0.19045; x86_64) WindowsTerminal');
  assert.equal(switchedRequest.headers['x-codex-window-id'], '00000000-0000-4000-8000-000000000002');
});

test('JarvisAI rejects non-streaming and off-origin model requests before forwarding credentials', async () => {
  const f = fixture();
  const plugin = await createJarvisAIPlugin({}, {}, { fetchImpl: f.fetchImpl });
  const loader = await plugin.auth.loader(async () => ({ type: 'api', key: API_KEY }));
  const nonStreaming = await loader.fetch(`${API_BASE}/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-6.1-sol', input: 'fixture prompt', stream: false }),
  });

  assert.equal(nonStreaming.status, 400);
  assert.equal(f.state.requests.length, 0);
  await assert.rejects(loader.fetch('https://other.example/v1/responses', {
    method: 'POST', body: JSON.stringify({ stream: true }),
  }), /JarvisAI/);
  await assert.rejects(loader.fetch(`${API_BASE}/chat/completions`, {
    method: 'POST', body: JSON.stringify({ stream: true }),
  }), /Responses API/);
  assert.equal(f.state.requests.length, 0);
});
