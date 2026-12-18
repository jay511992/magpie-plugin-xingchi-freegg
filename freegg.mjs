import { readFileSync } from 'node:fs';

import { CODEX_FINGERPRINT_HEADERS, resolveBlindUserAgent } from './ua.mjs';
import { cyberPolicyResponse } from './cyber-policy.mjs';
import { freeggAccessExpiresAt } from './freegg-session.mjs';

const ORIGIN = 'https://freegg.app';
const icon = `data:image/png;base64,${readFileSync(new URL('./icons/128.png', import.meta.url)).toString('base64')}`;

class SiteError extends Error {
  constructor(code, message = {
    needs_login: 'FreeGG 令牌已失效或被撤销，请重新生成并更新账号',
    needs_attention: 'FreeGG 要求人工验证，请在网站完成验证后重试',
    refresh_conflict: 'FreeGG 会话刚刚续期或状态冲突，请稍后刷新额度',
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

function dailyCheckinStatus(status, checkin) {
  if (status?.checkin_enabled === false) {
    return { outcome: 'inactive', message: '标准签到未开放；每日自动补贴状态无法确认' };
  }
  if (status?.checkin_enabled === true && checkin?.enabled === true) {
    if (checkin.stats?.checked_in_today === true) return { outcome: 'done', message: '今日已签到' };
    if (checkin.stats?.checked_in_today === false) {
      return { outcome: 'action_required', message: '今日未签到，请在 FreeGG 网站完成签到' };
    }
  }
  return { outcome: 'action_required', message: '无法确认今天是否已签到，请在 FreeGG 网站核对' };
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
    let body;
    try {
      body = await response.json();
    } catch {
      if (signal?.aborted) throw new SiteError('cancelled');
    }
    const stopped = cyberPolicyResponse(body, { id: 'freegg' }, response.status);
    if (stopped) {
      const classified = await stopped.json();
      const error = new SiteError('cyber_policy', classified.error.message);
      error.err_type = 'cyber_policy';
      throw error;
    }
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get('retry-after'));
      const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 60;
      throw new SiteError('error', `FreeGG 站点限流,请约 ${wait} 秒后重试`);
    }
    if (response.status === 401) throw new SiteError('needs_login');
    if (response.status === 403) throw new SiteError('needs_attention');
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
    let body;
    try { body = await response.json(); } catch {
      if (signal?.aborted) throw new SiteError('cancelled');
    }
    const stopped = cyberPolicyResponse(body, { id: 'freegg' }, response.status);
    if (stopped) {
      const classified = await stopped.json();
      const error = new SiteError('cyber_policy', classified.error.message);
      error.err_type = 'cyber_policy';
      throw error;
    }
    if (response.status === 429) {
      // 限流不是会话过期:保持已登录状态,把等待时间如实交给调用方。
      const retryAfter = Number(response.headers.get('retry-after'));
      const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 60;
      throw new SiteError('error', `FreeGG 站点限流,请约 ${wait} 秒后重试`);
    }
    if (response.status === 401) {
      if (['AUTH_TOKEN_EXPIRED', 'AUTH_SESSION_REVOKED', 'AUTH_UNAUTHORIZED'].includes(body?.code)) {
        const expired = new SiteError('needs_login', 'FreeGG 登录会话已过期，请重新用 GitHub 登录');
        expired.signIn = 'expired';
        throw expired;
      }
      throw new SiteError('error', 'FreeGG 拒绝了会话续期，但未确认登录已失效');
    }
    if (response.status === 403) {
      if (body?.code === 'AUTH_ORIGIN_FORBIDDEN') {
        throw new SiteError('needs_attention', 'FreeGG 拒绝了会话来源；请检查登录来源设置后再试');
      }
      throw new SiteError('needs_attention');
    }
    if (response.status === 409) {
      if (['AUTH_REFRESH_RACE', 'AUTH_SESSION_MISMATCH'].includes(body?.code)) throw new SiteError('refresh_conflict');
      throw new SiteError('error', 'FreeGG 会话续期发生冲突，未更改登录状态');
    }
    const bundle = body?.success === true ? body.data : undefined;
    const refreshCookie = (response.headers.getSetCookie?.() ?? [])
      .map(entry => /(?:^|;\s*)new_api_refresh=([^;]+)/.exec(entry)?.[1])
      .find(Boolean);
    const access = bundle?.access_token;
    const expires = freeggAccessExpiresAt(bundle);
    if (!response.ok || !refreshCookie || typeof access !== 'string' || !access ||
        !Number.isFinite(expires) || expires <= 0) {
      throw new SiteError('error', 'FreeGG 会话刷新未返回完整的轮换凭据');
    }
    return { access, refresh: refreshCookie, expires };
  }

  const externalId = auth => auth?.metadata?.externalId ?? auth?.accountId;

  function lockedAccountId(initial, current) {
    const initialId = externalId(initial);
    const currentId = externalId(current);
    if (initialId != null && currentId != null && String(initialId) !== String(currentId)) {
      throw new SiteError('error', 'FreeGG 账号在操作期间已更换，请刷新账号信息后重试');
    }
    return initialId ?? currentId;
  }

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

  async function rotateAccount(initial, signal) {
    const authClient = input?.client?.auth;
    if (typeof authClient?.lock !== 'function' || typeof authClient?.set !== 'function') {
      throw new SiteError('error', 'Magpie 宿主不支持账号持久化，无法安全续期 GitHub 会话');
    }
    return authClient.lock({ path: { id: 'freegg' } }, async latest => {
      const current = latest && typeof latest === 'object' ? latest : initial;
      const expectedId = lockedAccountId(initial, current);
      if (current?.type !== 'oauth' || !current.refresh) return undefined;
      let profile;
      let account;
      if (typeof current.access === 'string' && current.access) {
        try {
          profile = await callJson('/api/user/self', { token: current.access, signal });
        } catch (error) {
          if (error?.code !== 'needs_login') throw error;
        }
      }
      if (profile) {
        account = accountIdentity(profile);
        if (expectedId != null && account.externalId !== String(expectedId)) {
          throw new SiteError('needs_login', 'FreeGG 返回了另一个账号，请确认网站登录后重新添加');
        }
        return { profile, auth: current };
      }

      const bundle = await refreshSession(current.refresh, signal);
      try {
        profile = await callJson('/api/user/self', { token: bundle.access, signal });
        account = accountIdentity(profile);
      } catch (error) {
        // 资料查询失败也不能丢失已轮换的 cookie；不把旧余额当成新查询结果。
        await authClient.set({ path: { id: 'freegg' }, body: oauthAccount(current, bundle, null) });
        if (error?.code === 'needs_login' && bundle.expires <= Date.now()) {
          throw new SiteError('error', 'FreeGG 返回的访问令牌已到期；已保存新续期会话，请检查系统时间后稍后刷新额度');
        }
        throw error;
      }
      if (expectedId != null && account.externalId !== String(expectedId)) {
        throw new SiteError('needs_login', 'FreeGG 返回了另一个账号，请确认网站登录后重新添加');
      }
      const nextAuth = oauthAccount(current, bundle, profile);
      await authClient.set({ path: { id: 'freegg' }, body: nextAuth });
      return { profile, auth: nextAuth };
    });
  }

  function balanceView(profile, status, checkin) {
    const quota = number(profile?.quota);
    if (!Number.isFinite(quota) || quota < 0) {
      throw new SiteError('error', 'FreeGG 未返回可确认的余额额度');
    }
    const quotaPerUnit = number(status?.quota_per_unit);
    if (!Number.isFinite(quotaPerUnit) || quotaPerUnit <= 0) {
      throw new SiteError('error', 'FreeGG 未返回可确认的余额额度');
    }
    const balance = quota / quotaPerUnit;
    return {
      user: accountIdentity(profile).identityLabel, plan: 'FreeGG', balance: formatMoney(balance),
      windows: [
        { name: '账户余额', balance, unit: 'USD' },
        { name: '每日签到', display: dailyCheckinStatus(status, checkin).message, aside: true }
      ]
    };
  }

  async function readCheckinStatus(token, status, signal) {
    if (status?.checkin_enabled !== true) return undefined;
    try {
      return await callJson('/api/user/checkin', { token, signal });
    } catch (error) {
      if (signal?.aborted || error?.code === 'cancelled' ||
          error?.err_type === 'cyber_policy' || error?.code === 'cyber_policy') throw error;
      return undefined;
    }
  }

  async function checkinStatusFor(token, signal) {
    try {
      const status = await callJson('/api/status', { anonymous: true, signal });
      const checkin = await readCheckinStatus(token, status, signal);
      return dailyCheckinStatus(status, checkin);
    } catch (error) {
      if (signal?.aborted || ['cancelled', 'needs_login', 'needs_attention'].includes(error?.code) ||
          error?.err_type === 'cyber_policy' || error?.code === 'cyber_policy') throw error;
      return dailyCheckinStatus(undefined, undefined);
    }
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
          const rotated = await rotateAccount(initial, signal);
          if (!rotated) {
            return { error: '该 FreeGG 账号没有 GitHub 登录会话，无法查询余额', windows: [] };
          }
          const status = await callJson('/api/status', { anonymous: true, signal });
          const checkin = await readCheckinStatus(rotated.auth.access, status, signal);
          return balanceView(rotated.profile, status, checkin);
        });
      }
      const token = initial?.panelToken;
      if (!token) {
        return {
          plan: 'API Key（仅模型调用）', windows: [
            { name: '每日签到', display: '模型 Key 无法查询签到，请添加网站账号', aside: true },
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
        if (externalId(initial) != null && account.externalId !== String(externalId(initial))) {
          throw new SiteError('needs_login', 'FreeGG 返回了另一个账号，请确认网站登录后重新添加');
        }
        const checkin = await readCheckinStatus(token, status, signal);
        return balanceView(profile, status, checkin);
      });
    } catch (error) {
      if (error?.err_type === 'cyber_policy' || error?.code === 'cyber_policy') {
        return { err_type: 'cyber_policy', error: error.message, windows: [] };
      }
      return { error: error instanceof SiteError ? error.message : 'FreeGG 查询失败，请稍后重试', windows: [] };
    }
  }

  async function checkin(getAuth, _provider, { signal } = {}) {
    const auth = await getAuth().catch(() => undefined);
    if (auth?.panelToken) {
      return serial(auth.metadata?.externalId ?? auth.panelToken, () => checkinStatusFor(auth.panelToken, signal))
        .catch(error => {
          if (error instanceof SiteError) throw error;
          throw new SiteError('error', `FreeGG 签到状态查询失败：${error?.message ?? '请稍后重试'}`);
        });
    }
    if (auth?.type === 'oauth' && !auth.refresh && auth.access) {
      return serial(auth.metadata?.externalId ?? auth.access, () => checkinStatusFor(auth.access, signal));
    }
    if (auth?.type !== 'oauth' || !auth.refresh) {
      return {
        outcome: auth?.type === 'oauth' ? 'ineligible' : 'inactive',
        message: auth?.type === 'oauth'
          ? '该 FreeGG GitHub 账号缺少会话 Cookie，请重新用 GitHub 登录后再领取每日补贴'
          : 'FreeGG 模型 API Key 无法查询签到；请添加网站账号'
      };
    }
    const authClient = input?.client?.auth;
    if (typeof authClient?.lock !== 'function' || typeof authClient?.set !== 'function') {
      return { outcome: 'failed', message: 'Magpie 宿主不支持账号持久化，无法保存续期后的会话' };
    }
    return serial(auth.metadata?.externalId ?? auth.refresh, async () => {
      const rotated = await rotateAccount(auth, signal);
      if (!rotated) {
        return { outcome: 'ineligible', message: '该 FreeGG 账号没有 GitHub 登录会话，无法领取每日补贴' };
      }
      return checkinStatusFor(rotated.auth.access, signal);
    }).catch(error => {
      if (error instanceof SiteError) throw error;
      throw new SiteError('error', `FreeGG 签到状态查询失败：${error?.message ?? '请稍后重试'}`);
    });
  }

  const methods = [
    ...(typeof browserLogin === 'function' ? [{
      id: 'github', type: 'oauth', label: 'FreeGG GitHub 登录（每日补贴）',
      authorize: async (_values, { signal } = {}) => {
        const start = await browserLogin(site, { signal });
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
      rotating: true,
      keepAlive: false,
      refreshLead: 60_000,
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
          const current = await rotateAccount(auth, signal);
          if (!current) return {};
          key = await discoverModelKey(current.auth, signal);
          if (!key) return {};
          await persistModelKey(current.auth, key);
        }
        return catalog(key, signal);
      }
    },
    // Kept on the factory result, not exported from index: the host treats
    // every exported function as a separate provider plugin.
    signIn
  };
}
