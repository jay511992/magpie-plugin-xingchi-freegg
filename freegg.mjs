import { readFileSync } from 'node:fs';

import { CODEX_FINGERPRINT_HEADERS, resolveBlindUserAgent } from './ua.mjs';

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

function number(value) {
  return typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : NaN;
}

function modelEntry(model, baseUrl) {
  const reasoningEfforts = model.id === 'gpt-6.3-astra'
    ? ['low', 'medium', 'high', 'xhigh', 'max', 'persistent']
    : undefined;
  return {
    id: model.id, name: model.display_name ?? model.id,
    api: { id: model.id, url: baseUrl, npm: '@ai-sdk/openai' },
    limit: { context: 128000, output: 32768 },
    ...(reasoningEfforts ? {
      reasoning: true,
      variants: Object.fromEntries(reasoningEfforts.map(effort => [effort, {}]))
    } : {}),
    tool_call: true,
    modalities: { input: ['text'], output: ['text'] },
    capabilities: {
      temperature: true,
      ...(reasoningEfforts ? { reasoning: true } : {}),
      toolcall: true, attachment: false, input: { text: true }, output: { text: true }
    }
  };
}

export async function createFreeggPlugin(input = {}, options = {}, { fetchImpl: fetchOverride, browserLogin } = {}) {
  const site = siteUrls(options);
  const fetchImpl = fetchOverride ?? fetch;
  const blindUserAgent = resolveBlindUserAgent(options?.userAgent);
  const queues = new Map();

  function serial(key, work) {
    const pending = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
    queues.set(key, pending);
    return pending.finally(() => { if (queues.get(key) === pending) queues.delete(key); });
  }

  async function callJson(path, { token, anonymous = false, signal } = {}) {
    const data = await callJsonMethod(path, { token, anonymous, signal, method: 'GET' });
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new SiteError('error');
    return data;
  }

  async function callJsonMethod(path, { token, anonymous = false, signal, method = 'GET' } = {}) {
    let response;
    try {
      response = await fetchImpl(new URL(path, `${site.apiOrigin}/`), {
        method,
        headers: {
          accept: 'application/json',
          ...CODEX_FINGERPRINT_HEADERS,
          'user-agent': blindUserAgent,
          ...(anonymous ? {} : { authorization: `Bearer ${token}` })
        },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(25000)]) : AbortSignal.timeout(25000),
        redirect: 'error'
      });
    } catch {
      throw new SiteError(signal?.aborted ? 'cancelled' : 'error');
    }
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get('retry-after'));
      const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 60;
      throw new SiteError('error', `FreeGG 站点限流,请约 ${wait} 秒后重试`);
    }
    if (response.status === 401) throw new SiteError('needs_login');
    if (response.status === 403) throw new SiteError('needs_attention');
    let body;
    try { body = await response.json(); } catch { throw new SiteError('error'); }
    if (!response.ok || body?.success !== true || body.data === undefined || body.data === null) {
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

  // FreeGG 的持久凭据是轮换的 new_api_refresh cookie：每次刷新都会吊销旧值并
  // 通过 Set-Cookie 返回新值；Origin 头必须等于站点 origin（SessionCookieOriginGuard）。
  async function refreshSession(refreshToken, signal) {
    let response;
    try {
      response = await fetchImpl(new URL('/api/user/auth/refresh', `${site.apiOrigin}/`), {
        method: 'POST',
        headers: {
          accept: 'application/json',
          ...CODEX_FINGERPRINT_HEADERS,
          'user-agent': blindUserAgent,
          origin: site.apiOrigin,
          cookie: `new_api_refresh=${refreshToken}`
        },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(25000)]) : AbortSignal.timeout(25000),
        redirect: 'error'
      });
    } catch {
      throw new SiteError(signal?.aborted ? 'cancelled' : 'error', 'FreeGG 会话刷新请求失败');
    }
    if (response.status === 429) {
      // 限流不是会话过期:保持已登录状态,把等待时间如实交给调用方。
      const retryAfter = Number(response.headers.get('retry-after'));
      const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 60;
      throw new SiteError('error', `FreeGG 站点限流,请约 ${wait} 秒后重试`);
    }
    if (response.status === 401 || response.status === 403 || response.status === 409) {
      const expired = new SiteError('needs_login', 'FreeGG 登录会话已过期，请重新用 GitHub 登录');
      expired.signIn = 'expired';
      throw expired;
    }
    let body;
    try { body = await response.json(); } catch { throw new SiteError('error', 'FreeGG 会话刷新响应格式异常'); }
    const bundle = body?.success === true ? body.data : undefined;
    const refreshCookie = (response.headers.getSetCookie?.() ?? [])
      .map(entry => /(?:^|;\s*)new_api_refresh=([^;]+)/.exec(entry)?.[1])
      .find(Boolean);
    const access = bundle?.access_token;
    const expires = Number(bundle?.session?.expires_at);
    if (!response.ok || !refreshCookie || typeof access !== 'string' || !access ||
        !Number.isFinite(expires) || expires <= 0) {
      throw new SiteError('error', 'FreeGG 会话刷新未返回完整的轮换凭据');
    }
    return { access, refresh: refreshCookie, expires: expires * 1000 };
  }

  const rotateSession = async (auth, signal) => {
    const bundle = await refreshSession(auth.refresh, signal);
    const profile = await callJson('/api/user/self', { token: bundle.access, signal });
    return { bundle, profile };
  };

  function oauthAccount(current, bundle, profile) {
    const metadata = { ...(current.metadata ?? {}) };
    if (profile) {
      const account = accountIdentity(profile);
      metadata.externalId = account.externalId;
      metadata.identityLabel = account.identityLabel;
      const quota = number(profile?.quota);
      if (Number.isFinite(quota) && quota >= 0) metadata.lastQuota = quota;
    }
    return {
      type: 'oauth',
      refresh: bundle.refresh,
      expires: bundle.expires,
      access: bundle.access,
      ...(current.accountId ? { accountId: current.accountId } : {}),
      metadata
    };
  }

  function balanceView(profile, signal) {
    const quota = number(profile?.quota);
    if (!Number.isFinite(quota) || quota < 0) {
      throw new SiteError('error', 'FreeGG 未返回可确认的余额额度');
    }
    return callJson('/api/status', { anonymous: true, signal }).then(status => {
      const quotaPerUnit = number(status.quota_per_unit);
      if (!Number.isFinite(quotaPerUnit) || quotaPerUnit <= 0) {
        throw new SiteError('error', 'FreeGG 未返回可确认的余额额度');
      }
      const balance = quota / quotaPerUnit;
      return {
        user: accountIdentity(profile).identityLabel, plan: 'FreeGG', balance: formatMoney(balance),
        windows: [
          { name: '账户余额', balance, unit: 'USD' },
          { name: '每日签到', display: status.checkin_enabled ? '站点已开放签到，请使用原浏览器助手执行' : 'GitHub 登录账号每天首次使用时会自动发放补贴', aside: true }
        ]
      };
    });
  }

  // 轮换后的新 cookie 必须立刻持久化，否则下一次调用会拿着已被吊销的旧值撞 401。
  // 锁内发现别的调用方已经推进了会话时，保留对方的进度，不回写旧链。
  async function persistRotation(current, bundle) {
    const authClient = input?.client?.auth;
    if (typeof authClient?.lock !== 'function' || typeof authClient?.set !== 'function') return;
    await authClient.lock({ path: { id: 'freegg' } }, async latest => {
      const latestAuth = latest && typeof latest === 'object' ? latest : current;
      if (latestAuth?.type !== 'oauth' || !latestAuth.refresh || latestAuth.refresh !== current.refresh) return;
      await authClient.set({ path: { id: 'freegg' }, body: oauthAccount(latestAuth, bundle, null) });
    });
  }

  const readModels = async (key, signal) => {
    let response;
    try {
      response = await fetchImpl(`${site.baseUrl}/models`, {
        headers: { accept: 'application/json', authorization: `Bearer ${key}`, 'user-agent': blindUserAgent,
          ...CODEX_FINGERPRINT_HEADERS },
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

  // GitHub 登录账号自动带上模型:用面板会话读取已有令牌,选一个启用且
  // 未过期的完整 key 挂到账号上;绝不创建或修改令牌。
  async function discoverModelKey(auth, signal) {
    const token = auth?.access ?? '';
    if (!token) throw new SiteError('needs_login', 'FreeGG 会话缺少访问令牌,请重新 GitHub 登录');
    const list = await callJson('/api/token/?p=1&size=100', { token, signal });
    const items = Array.isArray(list?.items) ? list.items : Array.isArray(list) ? list : [];
    const now = Math.floor(Date.now() / 1000);
    const usable = items.filter(item =>
      Number(item?.status) === 1 &&
      (Number(item?.expired_time) === -1 || Number(item?.expired_time) > now)
    );
    const preferred = usable.find(item => item?.name === 'default') ?? usable[0];
    if (!preferred?.id) return undefined;
    const detail = await callJsonMethod(`/api/token/${preferred.id}/key`, { token, signal, method: 'POST' });
    const key = typeof detail === 'string' ? detail : detail?.key;
    // FreeGG 的令牌 Key 是站点自定义前缀(实测 JqyQ…,48 字符),不一定是
    // sk-。只拒绝明显打码(带 * )或过短的值。
    if (typeof key !== 'string' || key.length < 20 || key.includes('*')) return undefined;
    return key;
  }

  async function persistModelKey(current, key) {
    const authClient = input?.client?.auth;
    if (typeof authClient?.lock !== 'function' || typeof authClient?.set !== 'function') return;
    await authClient.lock({ path: { id: 'freegg' } }, async latest => {
      const latestAuth = latest && typeof latest === 'object' ? latest : current;
      if (latestAuth?.type !== 'oauth' || !latestAuth.refresh) return;
      if (latestAuth.metadata?.modelKey === key) return;
      await authClient.set({
        path: { id: 'freegg' },
        body: { ...oauthAccount(latestAuth, { refresh: latestAuth.refresh, expires: latestAuth.expires, access: latestAuth.access }, null), metadata: { ...latestAuth.metadata, modelKey: key } },
      });
    });
  }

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
      if (initial?.type === 'oauth' && initial.refresh) {
        return await serial(initial.metadata?.externalId ?? initial.refresh, async () => {
          const authClient = input?.client?.auth;
          if (typeof authClient?.lock !== 'function' || typeof authClient?.set !== 'function') {
            throw new SiteError('error', 'Magpie 宿主不支持账号持久化，无法安全续期 GitHub 会话');
          }
          const rotated = await authClient.lock({ path: { id: 'freegg' } }, async latest => {
            const current = latest && typeof latest === 'object' ? latest : initial;
            if (current?.type !== 'oauth' || !current.refresh) return undefined;
            const { bundle, profile } = await rotateSession(current, signal);
            await authClient.set({ path: { id: 'freegg' }, body: oauthAccount(current, bundle, profile) });
            return profile;
          });
          if (!rotated) {
            return { error: '该 FreeGG 账号没有 GitHub 登录会话，无法查询余额', windows: [] };
          }
          return balanceView(rotated, signal);
        });
      }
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
    const auth = await getAuth().catch(() => undefined);
    if (auth?.type !== 'oauth' || !auth.refresh) {
      return {
        outcome: auth?.type === 'oauth' ? 'ineligible' : 'inactive',
        message: auth?.type === 'oauth'
          ? '该 FreeGG GitHub 账号缺少会话 Cookie，请重新用 GitHub 登录后再领取每日补贴'
          : 'FreeGG GitHub 登录账号才支持每日补贴；模型 Key 或令牌账号请用余额刷新'
      };
    }
    const authClient = input?.client?.auth;
    if (typeof authClient?.lock !== 'function' || typeof authClient?.set !== 'function') {
      return { outcome: 'failed', message: 'Magpie 宿主不支持账号持久化，无法保存续期后的会话' };
    }
    return authClient.lock({ path: { id: 'freegg' } }, async latest => {
      const current = latest && typeof latest === 'object' ? latest : auth;
      if (current?.type !== 'oauth' || !current.refresh) {
        return { outcome: 'ineligible', message: '该 FreeGG 账号没有 GitHub 登录会话，无法领取每日补贴' };
      }
      const { bundle, profile } = await rotateSession(current, signal);
      const quota = number(profile.quota);
      if (!Number.isFinite(quota) || quota < 0) {
        throw new SiteError('error', 'FreeGG 未返回可确认的余额额度');
      }
      const baseline = number(current.metadata?.lastQuota);
      const delta = Number.isFinite(baseline) ? quota - baseline : 0;
      await authClient.set({ path: { id: 'freegg' }, body: oauthAccount(current, bundle, profile) });
      if (delta > 0) {
        const status = await callJson('/api/status', { anonymous: true, signal });
        const quotaPerUnit = number(status.quota_per_unit);
        const credit = Number.isFinite(quotaPerUnit) && quotaPerUnit > 0 ? delta / quotaPerUnit : NaN;
        if (!Number.isFinite(credit)) {
          return { outcome: 'done', message: '已续期会话并保存最新余额；站点未返回可换算的额度单位' };
        }
        return { outcome: 'claimed', credit };
      }
      return { outcome: 'done', message: '已续期 FreeGG 会话；本次未检测到新增补贴' };
    }).catch(error => {
      if (error?.signIn === 'expired' || error?.code === 'needs_login') throw error;
      throw new SiteError('error', `FreeGG 每日补贴失败：${error?.message ?? '请稍后重试'}`);
    });
  }

  const methods = [
    ...(typeof browserLogin === 'function' ? [{
      id: 'github', type: 'oauth', label: 'FreeGG GitHub 登录（每日补贴）',
      authorize: async () => {
        const start = await browserLogin(site);
        return typeof start === 'function' ? await start() : start;
      },
    }] : []),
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
      async refresh(auth) {
        if (auth?.type !== 'oauth' || !auth.refresh) return {};
        const bundle = await refreshSession(auth.refresh);
        await persistRotation(auth, bundle);
        return { refresh: bundle.refresh, expires: bundle.expires, access: bundle.access };
      },
      async loader(getAuth) {
        const initial = await getAuth();
        // GitHub 账号:Key 存在 metadata.modelKey(discovery 保存);模型 Key 账号:存在 key。
        const initialKey = initial?.key ?? initial?.metadata?.modelKey;
        if (!initialKey) return {};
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
            const key = (await getAuth())?.key ?? (await getAuth())?.metadata?.modelKey;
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
        if (auth?.type === 'api') {
          if (!auth.key) return {};
          return catalog(auth.key, signal);
        }
        if (auth?.type !== 'oauth' || !auth.refresh) return {};
        // GitHub 账号:优先用已保存的模型 key;没有则用面板会话发现一次。
        let key = auth.metadata?.modelKey;
        if (!key) {
          key = await discoverModelKey(auth, signal);
          if (!key) return {};
          await persistModelKey(auth, key);
        }
        return catalog(key, signal);
      }
    },
    // Kept on the factory result, not exported from index: the host treats
    // every exported function as a separate provider plugin.
    signIn
  };
}
