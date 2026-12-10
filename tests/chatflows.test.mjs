import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';

const directory = process.env.MAGPIE_PLUGIN_UNDER_TEST ?? fileURLToPath(new URL('../', import.meta.url));
const { ChatflowsAIPlugin, XingchiPlugin } = await import(pathToFileURL(join(directory, 'index.mjs')).href);
const nativeFetch = globalThis.fetch;
const TEXT = 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"实时回复"}\n\n';
const TOOL = 'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc_stream","call_id":"call_stream","name":"smoke_tool","arguments":"","status":"in_progress"}}\n\n';
const ARGUMENTS = 'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_stream","output_index":0,"delta":"{\\\"ok\\\":true}"}\n\n';
const COMPLETED = 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_stream","status":"completed","output":[]}}\n\n';
const CYBER_MESSAGE = '站点出错了，请稍后重试；多次出现请联系管理员';

async function fixture(t, { factory = ChatflowsAIPlugin, options = {}, prefix = TEXT, truncated = false, status = 200,
  error = { error: { message: 'upstream unavailable' } } } = {}) {
  const requests = [];
  let upstream;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ authorization: request.headers.authorization, userAgent: request.headers['user-agent'],
      body: JSON.parse(Buffer.concat(chunks).toString()) });
    upstream = response;
    if (status !== 200) {
      response.writeHead(status, { 'content-type': 'application/json' });
      return response.end(JSON.stringify(error));
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(prefix);
    if (truncated) response.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const workspace = await mkdtemp(join(tmpdir(), 'magpie-chatflows-stream-'));
  const controller = new AbortController();
  globalThis.fetch = (input, init) => {
    const request = new Request(input, init);
    const source = new URL(request.url);
    assert.equal(source.origin, 'https://ai.chatflowsai.com');
    return nativeFetch(new Request(new URL(source.pathname + source.search, origin), request));
  };
  t.after(async () => {
    controller.abort();
    globalThis.fetch = nativeFetch;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(workspace, { recursive: true, force: true });
  });
  const plugin = await factory({ directory: workspace }, options);
  const auth = { type: 'api', key: 'fixture-chatflows-model-key', metadata: { site: 'chatflowsai' } };
  const loader = await plugin.auth.loader(async () => auth);
  return {
    requests,
    complete: tail => upstream.end(tail),
    request: () => loader.fetch('https://ai.chatflowsai.com/v1/responses', {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: controller.signal,
      body: JSON.stringify({ model: 'gpt-6-astra', input: [{ role: 'user', content: 'stream smoke' }], stream: true,
        reasoning: { effort: 'max' },
        tools: [{ type: 'function', name: 'smoke_tool', parameters: { type: 'object', properties: {} } }],
      }),
    }),
  };
}

async function beforeCompletion(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new assert.AssertionError({
        message: 'ChatflowsAI must forward SSE before the upstream finishes',
      })), 2000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function assertStreaming(t, options) {
  const prefix = options?.prefix ?? TEXT;
  const tail = prefix === TOOL ? ARGUMENTS + COMPLETED : COMPLETED;
  const f = await fixture(t, options);
  const response = await beforeCompletion(f.request());
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  while (bytes < Buffer.byteLength(prefix)) {
    const chunk = await beforeCompletion(reader.read());
    assert.equal(chunk.done, false);
    chunks.push(Buffer.from(chunk.value));
    bytes += chunk.value.byteLength;
  }
  assert.equal(Buffer.concat(chunks).toString(), prefix);
  f.complete(tail);
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    chunks.push(Buffer.from(chunk.value));
  }
  assert.equal(Buffer.concat(chunks).toString(), prefix + tail);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].authorization, 'Bearer fixture-chatflows-model-key');
  assert.equal(f.requests[0].body.tools[0].name, 'smoke_tool');
}

test('ChatflowsAI forwards text before response.completed with default options', async t => {
  await assertStreaming(t);
});

test('obsolete bufferChatflowsStream true cannot delay ChatflowsAI tool calls', async t => {
  await assertStreaming(t, { options: { bufferChatflowsStream: true }, prefix: TOOL });
});

test('legacy Xingchi accounts routed to ChatflowsAI ignore obsolete buffering options', async t => {
  await assertStreaming(t, { factory: XingchiPlugin, options: { bufferChatflowsStream: true } });
});

test('ChatflowsAI forwards an incomplete SSE unchanged without retrying or synthesizing 502', async t => {
  const f = await fixture(t, { options: { bufferChatflowsStream: true }, truncated: true });
  const response = await f.request();
  assert.equal(response.status, 200);
  assert.equal(await response.text(), TEXT);
  assert.equal(f.requests.length, 1);
});

test('ChatflowsAI preserves a real upstream HTTP 502 without retrying', async t => {
  const f = await fixture(t, { options: { bufferChatflowsStream: true }, status: 502 });
  const response = await f.request();
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: { message: 'upstream unavailable' } });
  assert.equal(f.requests.length, 1);
});

test('ChatflowsAI cyber 400 reports cyber_policy without telling the caller to retry', async t => {
  const f = await fixture(t, { status: 400, error: { error: { message: CYBER_MESSAGE } } });
  const response = await f.request();
  const body = await response.json();
  assert.equal(body.error.err_type, 'cyber_policy');
  assert.equal(body.error.type, 'cyber_policy');
  assert.equal(body.error.code, 'cyber_policy');
  assert.doesNotMatch(body.error.message, /重试|retry/i);
  assert.equal(f.requests.length, 1);
});

test('explicit cyber_policy takes precedence over client and max-effort retries', async t => {
  const f = await fixture(t, { status: 403, options: { userAgent: 'cursor' }, error: {
    err_type: 'cyber_policy', error: { code: 'client_not_allowed', message: 'max is not supported, retry with xhigh' },
  } });
  const response = await f.request();
  const body = await response.json();
  assert.equal(body.error.err_type, 'cyber_policy');
  assert.equal(body.error.type, 'cyber_policy');
  assert.equal(body.error.code, 'cyber_policy');
  assert.doesNotMatch(body.error.message, /重试|retry/i);
  assert.equal(f.requests.length, 1);
});

test('ChatflowsAI leaves chat User-Agent to ua-switcher and returns 403 client_not_allowed unchanged', async t => {
  const f = await fixture(t, { status: 403,
    error: { error: { code: 'client_not_allowed', message: 'client not allowed' } } });
  const response = await f.request();
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: { code: 'client_not_allowed', message: 'client not allowed' } });
  assert.equal(f.requests.length, 1);
  assert.notEqual(f.requests[0].userAgent, 'opencode/1.19.6');
});

test('legacy ChatflowsAI accounts report cyber_policy through the same terminal path', async t => {
  const f = await fixture(t, { factory: XingchiPlugin, status: 400,
    error: { error: { err_type: 'cyber_policy', message: CYBER_MESSAGE } } });
  const response = await f.request();
  const body = await response.json();
  assert.equal(body.error.err_type, 'cyber_policy');
  assert.equal(body.error.type, 'cyber_policy');
  assert.equal(body.error.code, 'cyber_policy');
  assert.doesNotMatch(body.error.message, /重试|retry/i);
  assert.equal(f.requests.length, 1);
});

test('ordinary ChatflowsAI HTTP 400 remains unchanged', async t => {
  const error = { error: { code: 'invalid_request_error', message: 'Unknown model; please retry with a valid model' } };
  const f = await fixture(t, { status: 400, error });
  const response = await f.request();
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), error);
  assert.equal(f.requests.length, 1);
});
