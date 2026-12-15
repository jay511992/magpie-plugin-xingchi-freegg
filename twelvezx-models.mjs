import { cyberPolicyResponse } from './cyber-policy.mjs';

const API_BASE = 'https://api.12zx.net/v1';
const MODEL_URLS = new Set([`${API_BASE}/responses`, `${API_BASE}/chat/completions`]);

function validateKey(value) {
  const key = typeof value === 'string' ? value.trim() : '';
  if (!/^[\x21-\x7e]{1,8192}$/.test(key) || /[{}"]/.test(key)) {
    throw new Error('请只填写 12ZX 控制台的模型 API Key');
  }
  return key;
}

// A website session can carry a paired key, but is never itself a model credential.
function modelKey(auth) {
  const key = auth?.key || auth?.metadata?.modelKey;
  return key ? validateKey(key) : '';
}

function positiveInteger(value, fallback) {
  const number = typeof value === 'string' ? Number(value) : value;
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

function configuredContextWindow(value) {
  const context = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  if (!Number.isSafeInteger(context) || context < 0) {
    throw new Error('twelvezxContext 请填写非负整数 tokens（例如 400000），0 表示使用站点目录规格');
  }
  return context;
}

function modelEntry(id, row, contextWindow) {
  // This is a user-selected catalog override, not a claim about upstream capacity.
  const context = contextWindow || positiveInteger(row.context_length, positiveInteger(row.context_window, 128000));
  const output = Math.min(context, positiveInteger(row.max_output_tokens ?? row.output_limit, 32768));
  const gpt6 = /^gpt-6(?:[.-]|$)/i.test(id);
  const reasoning = (row.supports_reasoning ?? row.reasoning ?? gpt6) === true;
  const tools = (row.supports_tools ?? row.tool_call) === true;
  const efforts = reasoning && gpt6 ? ['low', 'medium', 'high', 'xhigh', 'max'] : [];
  if (reasoning && id === 'gpt-6.3-astra') efforts.push('persistent');
  const name = [row.display_name, row.name].find(value => typeof value === 'string' && value.trim());
  return {
    id, name: name?.trim() || id,
    api: { id, url: API_BASE, npm: '@ai-sdk/openai' },
    limit: { context, output },
    reasoning, tool_call: tools,
    modalities: { input: ['text'], output: ['text'] },
    variants: Object.fromEntries(efforts.map(effort => [effort, {}])),
    capabilities: {
      reasoning, toolcall: tools, attachment: false,
      input: { text: true }, output: { text: true },
    },
  };
}

export function createTwelveZXModels({ fetchImpl = fetch, userAgent, contextWindow = 400000 } = {}) {
  const context = configuredContextWindow(contextWindow);
  async function readModels(key, signal) {
    if (signal?.aborted) throw new Error('12ZX 模型目录请求已取消');
    const timeout = AbortSignal.timeout(25_000);
    const headers = new Headers({ accept: 'application/json', authorization: `Bearer ${key}` });
    if (userAgent) headers.set('user-agent', userAgent);
    let response;
    try {
      response = await fetchImpl(new Request(`${API_BASE}/models`, {
        headers, redirect: 'error', credentials: 'omit',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      }));
    } catch {
      throw new Error(signal?.aborted ? '12ZX 模型目录请求已取消' : '无法连接 12ZX 模型目录');
    }
    const payload = await response.json().catch(() => null);
    const stopped = cyberPolicyResponse(payload, { id: 'twelvezx' }, response.status);
    if (stopped) throw new Error((await stopped.json()).error.message);
    if (response.status === 401) throw new Error('12ZX 模型 API Key 无效或已失效');
    if (response.status === 403) throw new Error('12ZX 拒绝访问模型目录，请检查模型 API Key 的权限');
    if (response.status === 429) throw new Error('12ZX 模型目录请求已限流');
    if (!response.ok) throw new Error(`12ZX 模型目录请求失败（HTTP ${response.status}）`);
    if (!Array.isArray(payload?.data)) throw new Error('12ZX 模型目录响应格式异常');
    const catalog = new Map();
    for (const row of payload.data) {
      const id = typeof row?.id === 'string' ? row.id.trim() : '';
      if (!id || id.length > 256 || /[\x00-\x1f\x7f]/.test(id)) continue;
      catalog.set(id, modelEntry(id, row, context));
    }
    if (!catalog.size) throw new Error('此 12ZX 模型 API Key 没有可用模型，请检查分组和权限');
    return Object.fromEntries(catalog);
  }

  const method = {
    id: 'key', type: 'api', label: '12ZX 模型 API Key（仅模型）',
    prompts: [{ type: 'password', key: 'apiKey', message: '请粘贴 12ZX 控制台的模型 API Key' }],
    async authorize(values, { signal } = {}) {
      try {
        const key = validateKey(values?.apiKey);
        await readModels(key, signal);
        return { type: 'success', key };
      } catch (error) {
        return { type: 'failed', error: error.message };
      }
    },
  };

  async function models(_provider, { auth, signal } = {}) {
    const key = modelKey(auth);
    return key ? readModels(key, signal) : {};
  }

  async function loader(getAuth) {
    const apiKey = modelKey(await getAuth());
    if (!apiKey) return {};
    return {
      baseURL: API_BASE, apiKey,
      async fetch(target, init = {}) {
        const url = new URL(target instanceof Request ? target.url : target, `${API_BASE}/`);
        if (!MODEL_URLS.has(url.href)) throw new Error('12ZX 仅支持本站 Responses 和 Chat Completions 接口');
        const request = new Request(target instanceof Request ? target : url, init);
        if (request.method !== 'POST') throw new Error('12ZX 模型请求仅支持 POST');

        // Magpie caches the loader; never reuse its initial key after an account change.
        const current = modelKey(await getAuth());
        if (!current) throw new Error('此账号未配置 12ZX 模型 API Key');
        const headers = new Headers(request.headers);
        for (const name of [
          'host', 'cookie', 'proxy-authorization', 'x-api-key', 'api-key', 'x-goog-api-key',
          'x-auth-token', 'x-access-token',
        ]) {
          headers.delete(name);
        }
        headers.set('authorization', `Bearer ${current}`);
        if (userAgent && !headers.has('user-agent')) headers.set('user-agent', userAgent);
        const response = await fetchImpl(new Request(request, { headers, redirect: 'error', credentials: 'omit' }));
        const type = response.headers.get('content-type')?.toLowerCase() ?? '';
        if (!type.includes('text/event-stream') && (!response.ok || type.includes('application/json'))) {
          const payload = await response.clone().json().catch(() => null);
          const stopped = cyberPolicyResponse(payload, { id: 'twelvezx' }, response.status);
          if (stopped) {
            await response.body?.cancel().catch(() => {});
            return stopped;
          }
        }
        return response;
      },
    };
  }

  return { method, models, loader, validateKey };
}
