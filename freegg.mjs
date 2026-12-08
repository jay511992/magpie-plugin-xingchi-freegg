import { readFileSync } from 'node:fs';

const ORIGIN = 'https://freegg.app';
const icon = `data:image/png;base64,${readFileSync(new URL('./icons/128.png', import.meta.url)).toString('base64')}`;

class SiteError extends Error {
  constructor(code, message = {
    needs_login: 'FreeGG 令牌已失效或被撤销，请重新生成并更新账号',
    needs_attention: 'FreeGG 要求人工验证，请在网站完成验证后重试',
    cancelled: '操作已取消',
    error: 'FreeGG 请求失败或响应格式异常'
  }[code]) {
    super(message);
    this.code = code;
  }
}

function siteUrls(options = {}) {
  const base = (value, fallback) => {
    const url = new URL(value ?? fallback);
    if (url.username || url.password || url.search || url.hash ||
        (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
      throw new Error('FreeGG 地址必须使用 HTTPS（本机测试可使用 HTTP）');
    }
    return url.href.replace(/\/+$/, '');
  };
  const own = options.sites?.freegg ?? {};
  const origin = base(own.panelBaseUrl ?? own.apiBaseUrl, ORIGIN);
  return { origin, apiOrigin: base(own.apiBaseUrl, origin), baseUrl: base(own.baseUrl, `${origin}/v1`) };
}

function normalizedToken(value) {
  const token = String(value ?? '').trim();
  if (token.length < 20 || token.length > 8192 || /[\s{}]/.test(token)) {
    throw new Error('请填写 FreeGG 安全设置生成的令牌，而不是网页会话 JSON');
  }
  return token;
}

function formatMoney(value) {
  return `${value.toFixed(Math.abs(value) > 0 && Math.abs(value) < 0.01 ? 6 : 2)} USD`;
}

function modelEntry(model, baseUrl) {
  return {
    id: model.id, name: model.display_name ?? model.id,
    api: { id: model.id, url: baseUrl, npm: '@ai-sdk/openai' },
    limit: { context: 128000, output: 32768 },
    tool_call: true,
    modalities: { input: ['text'], output: ['text'] },
    capabilities: { temperature: true, toolcall: true, attachment: false, input: { text: true }, output: { text: true } }
  };
}

export async function createFreeggPlugin(input = {}, options = {}, dependencies = {}) {
  const site = siteUrls(options);
  const fetchImpl = dependencies.fetchImpl ?? fetch;
  const queues = new Map();

  function serial(key, work) {
    const pending = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
    queues.set(key, pending);
    return pending.finally(() => { if (queues.get(key) === pending) queues.delete(key); });
  }

  async function callJson(path, { token, anonymous = false, signal } = {}) {
    let response;
    try {
      response = await fetchImpl(new URL(path, `${site.apiOrigin}/`), {
        headers: {
          accept: 'application/json',
          ...(anonymous ? {} : { authorization: `Bearer ${token}` })
        },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(25000)]) : AbortSignal.timeout(25000),
        redirect: 'error'
      });
    } catch {
      throw new SiteError(signal?.aborted ? 'cancelled' : 'error');
    }
    if (response.status === 401) throw new SiteError('needs_login');
    if (response.status === 403) throw new SiteError('needs_attention');
    let body;
    try { body = await response.json(); } catch { throw new SiteError('error'); }
    if (!response.ok || body?.success !== true || !body.data || typeof body.data !== 'object' || Array.isArray(body.data)) {
      throw new SiteError('error');
    }
    return body.data;
  }

  function accountIdentity(data) {
    const externalId = Number(data?.id);
    if (!Number.isSafeInteger(externalId) || externalId <= 0) throw new SiteError('error', 'FreeGG 未返回有效的账号 ID');
    const label = [data.username, data.email].find(value => typeof value === 'string' && value.trim());
    return { externalId: String(externalId), identityLabel: label?.trim().slice(0, 64) ?? `账号 #${externalId}` };
  }

  const identity = async (token, expectedExternalId, signal) => {
    const account = accountIdentity(await callJson('/api/user/self', { token, signal }));
    if (expectedExternalId && account.externalId !== expectedExternalId) {
      throw new SiteError('needs_login', 'FreeGG 返回了另一个账号，请确认网站登录后重新添加');
    }
    return account;
  };

  const readModels = async (key, signal) => {
    let response;
    try {
      response = await fetchImpl(`${site.baseUrl}/models`, {
        headers: { accept: 'application/json', authorization: `Bearer ${key}` },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(25000)]) : AbortSignal.timeout(25000),
        redirect: 'error'
      });
    } catch { throw new SiteError(signal?.aborted ? 'cancelled' : 'error'); }
    if (response.status === 401) throw new SiteError('needs_login', 'FreeGG 模型 API Key 已失效，请重新填写');
    if (response.status === 403) throw new SiteError('needs_attention');
    let data;
    try { data = await response.json(); } catch { throw new SiteError('error'); }
    if (!response.ok || !Array.isArray(data?.data) ||
        data.data.some(model => typeof model?.id !== 'string' || !model.id || model.id.length > 256)) {
      throw new SiteError('error', '模型目录格式异常');
    }
    return data.data.filter(model => !/^(gpt-image|dall-e|sora)(?:-|$)/.test(model.id));
  };
  const catalog = async (key, signal) => Object.fromEntries(
    (await readModels(key, signal)).map(model => [model.id, modelEntry(model, site.baseUrl)])
  );

  async function signIn(values, signal) {
    const token = normalizedToken(values.accessToken);
    const account = await identity(token, undefined, signal);
    return {
      type: 'success', access: token, refresh: '', panelToken: token, expires: 0,
      accountId: account.externalId,
      metadata: { externalId: account.externalId, identityLabel: account.identityLabel, checkinOnly: true }
    };
  }

  async function usage(getAuth, _provider, { signal } = {}) {
    const initial = await getAuth();
    try {
      const token = initial?.panelToken;
      if (!token) {
        return {
          plan: 'API Key（仅模型调用）', windows: [
            { name: '每日签到', display: '站点未开放签到；模型调用仍可使用', aside: true },
            { name: '账户余额', display: '请添加长期只读令牌账号查询余额', aside: true }
          ]
        };
      }
      return await serial(initial.metadata?.externalId ?? token, async () => {
        const [profile, status] = await Promise.all([
          callJson('/api/user/self', { token, signal }),
          callJson('/api/status', { anonymous: true, signal })
        ]);
        const account = accountIdentity(profile);
        if (initial.metadata?.externalId && account.externalId !== initial.metadata.externalId) {
          throw new SiteError('needs_login', 'FreeGG 返回了另一个账号，请确认网站登录后重新添加');
        }
        const number = value => typeof value === 'number' || (typeof value === 'string' && value.trim())
          ? Number(value) : NaN;
        const quota = number(profile.quota);
        const quotaPerUnit = number(status.quota_per_unit);
        if (!Number.isFinite(quota) || quota < 0 || !Number.isFinite(quotaPerUnit) || quotaPerUnit <= 0) {
          throw new SiteError('error', 'FreeGG 未返回可确认的余额额度');
        }
        const balance = quota / quotaPerUnit;
        return {
          user: account.identityLabel, plan: 'FreeGG', balance: formatMoney(balance),
          windows: [
            { name: '账户余额', balance, unit: 'USD' },
            { name: '每日签到', display: status.checkin_enabled ? '站点已开放签到，请使用原浏览器助手执行' : '站点未开放签到，仅刷新余额', aside: true }
          ]
        };
      });
    } catch (error) {
      return { error: error instanceof SiteError ? error.message : 'FreeGG 查询失败，请稍后重试', windows: [] };
    }
  }

  async function checkin(getAuth, _provider, { signal } = {}) {
    void getAuth;
    void signal;
    return { outcome: 'inactive', message: 'FreeGG 当前未开放签到，仅支持余额刷新' };
  }

  const methods = [
    {
      id: 'session', type: 'api', label: 'FreeGG 长期只读令牌（余额）',
      prompts: [{ type: 'password', key: 'accessToken', message: '安全设置中生成的长期令牌（只读本人资料）' }],
      async authorize(values, { signal } = {}) {
        try { return await signIn(values, signal); }
        catch (error) { return { type: 'failed', error: error.message }; }
      }
    },
    {
      id: 'key', type: 'api', label: 'FreeGG 模型 API Key（模型调用）',
      prompts: [{ type: 'password', key: 'apiKey', message: '模型 API Key' }],
      async authorize(values, { signal } = {}) {
        try {
          const key = normalizedToken(values.apiKey);
          await readModels(key, signal);
          return { type: 'success', key };
        } catch (error) { return { type: 'failed', error: error.message }; }
      }
    }
  ];

  return {
    async config(config) {
      config.provider ??= {};
      config.provider.freegg = { ...config.provider.freegg, name: 'FreeGG', npm: '@ai-sdk/openai', api: site.baseUrl, models: {} };
    },
    auth: {
      provider: 'freegg', icon, methods, usage, checkin,
      async refresh() { return {}; },
      async loader(getAuth) {
        const initial = await getAuth();
        if (!initial?.key) return {};
        return {
          baseURL: site.baseUrl, apiKey: initial.key,
          async fetch(target, init = {}) {
            const url = new URL(target instanceof Request ? target.url : target, `${site.baseUrl}/`);
            if (url.origin !== new URL(site.baseUrl).origin) {
              throw new SiteError('error', '模型请求只能发送到 FreeGG 配置的同源网关');
            }
            if (!url.pathname.startsWith(new URL(`${site.baseUrl}/`).pathname)) {
              throw new SiteError('error', '模型 API Key 只能用于 FreeGG 模型接口');
            }
            const request = new Request(target instanceof Request ? target : url, init);
            const headers = new Headers(request.headers);
            for (const name of ['authorization', 'x-api-key', 'x-goog-api-key']) headers.delete(name);
            const key = (await getAuth())?.key;
            if (!key) throw new Error('此账号没有模型 API Key，请重新添加 FreeGG 模型账号');
            headers.set('authorization', `Bearer ${key}`);
            return fetchImpl(new Request(request, { headers, redirect: 'manual' }));
          }
        };
      }
    },
    provider: {
      id: 'freegg',
      async models(_provider, { auth, signal } = {}) {
        if (auth?.type !== 'api' || !auth.key) return {};
        return catalog(auth.key, signal);
      }
    },
    // Kept on the factory result, not exported from index: the host treats
    // every exported function as a separate provider plugin.
    signIn
  };
}
