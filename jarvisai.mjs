import { CODEX_FINGERPRINT_HEADERS, resolveBlindUserAgent } from './ua.mjs';
import { cyberPolicyResponse } from './cyber-policy.mjs';

const ORIGIN = 'https://jarvisai.to';
const API_BASE = `${ORIGIN}/v1`;
const RESPONSES_URL = `${API_BASE}/responses`;
const SESSION_CONTEXT_LIMIT = 270000;
const DEFAULT_OUTPUT_LIMIT = 32768;

function apiKey(value) {
  const key = typeof value === 'string' ? value.trim() : '';
  if (!/^[\x21-\x7e]{1,8192}$/.test(key) || /[{}"]/.test(key)) {
    throw new Error('请只填写 JarvisAI 模型 API Key');
  }
  return key;
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

function modelEntry(id, model) {
  // JarvisAI limits the whole session even when the underlying model supports more.
  const context = Math.min(SESSION_CONTEXT_LIMIT,
    positiveInteger(model.context_length ?? model.context_window, SESSION_CONTEXT_LIMIT));
  const output = Math.min(context, positiveInteger(model.max_output_tokens ?? model.output_limit, DEFAULT_OUTPUT_LIMIT));
  const efforts = ['low', 'medium', 'high', 'xhigh'];
  const supportsTools = model.supports_tools !== false && model.tool_call !== false;
  return {
    id,
    name: model.display_name || model.name || id,
    api: { id, url: API_BASE, npm: '@ai-sdk/openai' },
    limit: { context, output },
    reasoning: true,
    tool_call: supportsTools,
    modalities: { input: ['text'] },
    variants: Object.fromEntries(efforts.map(effort => [effort, {}])),
    capabilities: {
      temperature: true,
      reasoning: true,
      toolcall: supportsTools,
      attachment: false,
      input: { text: true },
      output: { text: true },
    },
  };
}

export async function createJarvisAIPlugin(_input = {}, options = {}, { fetchImpl = fetch } = {}) {
  const userAgent = resolveBlindUserAgent(options?.userAgent);

  async function readModels(key, signal) {
    const timeout = AbortSignal.timeout(25000);
    let response;
    try {
      response = await fetchImpl(new Request(`${API_BASE}/models`, {
        headers: {
          accept: 'application/json', authorization: `Bearer ${key}`,
          'user-agent': userAgent, ...CODEX_FINGERPRINT_HEADERS,
        },
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      }));
    } catch {
      throw new Error(signal?.aborted ? 'JarvisAI 模型目录请求已取消' : '无法连接 JarvisAI 模型目录');
    }
    const payload = await response.json().catch(() => null);
    const stopped = cyberPolicyResponse(payload, { id: 'jarvisai' }, response.status);
    if (stopped) throw new Error((await stopped.json()).error.message);
    if (response.status === 401) throw new Error('JarvisAI API Key 无效或已失效');
    if (response.status === 403) throw new Error('JarvisAI 拒绝此 Key，请确认创建时选择了 Codex（GPT）分组');
    if (response.status === 429) {
      const seconds = Number(response.headers.get('retry-after'));
      const wait = Number.isFinite(seconds) && seconds > 0 ? `，请等待 ${seconds} 秒` : '';
      throw new Error(`JarvisAI 模型目录限流${wait}`);
    }
    if (!response.ok) throw new Error(`JarvisAI 模型目录请求失败（HTTP ${response.status}）`);
    const rows = payload?.data;
    if (!Array.isArray(rows)) throw new Error('JarvisAI 模型目录响应格式异常');
    const models = new Map();
    for (const model of rows) {
      if (typeof model?.id !== 'string' || !model.id.trim() || model.id.length > 256) continue;
      const id = model.id.trim();
      models.set(id, modelEntry(id, model));
    }
    if (models.size === 0) throw new Error('此 JarvisAI API Key 没有可用模型，请检查 Codex（GPT）分组');
    return Object.fromEntries(models);
  }

  const methods = [{
    id: 'key',
    type: 'api',
    label: 'JarvisAI API Key（Codex 模型）',
    prompts: [{
      type: 'password',
      key: 'apiKey',
      message: '请粘贴 JarvisAI 控制台中 Codex（GPT）分组的 API Key',
    }],
    async authorize(values, { signal } = {}) {
      try {
        const key = apiKey(values?.apiKey);
        await readModels(key, signal);
        return { type: 'success', key };
      } catch (error) {
        return { type: 'failed', error: error.message };
      }
    },
  }];

  return {
    async config(config) {
      config.provider ??= {};
      config.provider.jarvisai = {
        ...config.provider.jarvisai,
        name: 'JarvisAI',
        npm: '@ai-sdk/openai',
        api: API_BASE,
        models: {},
      };
    },
    auth: {
      provider: 'jarvisai',
      methods,
      async loader(getAuth) {
        const initial = await getAuth();
        if (!initial?.key) return {};
        const key = apiKey(initial.key);
        return {
          baseURL: API_BASE,
          apiKey: key,
          async fetch(target, init = {}) {
            const url = new URL(target instanceof Request ? target.url : target, `${API_BASE}/`);
            if (url.href !== RESPONSES_URL) {
              throw new Error('JarvisAI 只支持本站的 OpenAI Responses API');
            }

            const request = new Request(target instanceof Request ? target : url, init);
            const payload = await request.clone().json().catch(() => null);
            if (request.method !== 'POST' || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
              return Response.json({ error: { type: 'invalid_request_error', message: 'JarvisAI 只支持 JSON 格式的 Responses 请求' } }, { status: 400 });
            }
            if (payload.stream !== true) {
              return Response.json({ error: { type: 'invalid_request_error', message: 'JarvisAI 只支持流式 Responses 请求，请启用 stream' } }, { status: 400 });
            }

            const headers = new Headers(request.headers);
            for (const name of ['x-api-key', 'x-goog-api-key', 'cookie', 'proxy-authorization']) headers.delete(name);
            headers.set('authorization', `Bearer ${apiKey((await getAuth())?.key)}`);
            if (!headers.has('user-agent')) headers.set('user-agent', userAgent);
            for (const [name, value] of Object.entries(CODEX_FINGERPRINT_HEADERS)) {
              if (!headers.has(name)) headers.set(name, value);
            }
            headers.set('content-type', 'application/json');
            headers.set('accept', 'text/event-stream');
            const response = await fetchImpl(new Request(request, { headers, redirect: 'error' }));
            const contentType = response.headers.get('content-type') ?? '';
            if (!contentType.includes('text/event-stream') && (!response.ok || contentType.includes('application/json'))) {
              const errorPayload = await response.clone().json().catch(() => null);
              const stopped = cyberPolicyResponse(errorPayload, { id: 'jarvisai' }, response.status);
              if (stopped) {
                if (response.body) await response.body.cancel().catch(() => {});
                return stopped;
              }
            }
            return response;
          },
        };
      },
    },
    provider: {
      id: 'jarvisai',
      async models(_provider, { auth, signal } = {}) {
        if (!auth?.key) return {};
        return readModels(apiKey(auth.key), signal);
      },
    },
  };
}
