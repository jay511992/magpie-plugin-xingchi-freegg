import { CODEX_FINGERPRINT_HEADERS, resolveBlindUserAgent } from './ua.mjs';
import { cyberPolicyResponse } from './cyber-policy.mjs';

const ORIGIN = 'https://jarvisai.to';
const API_BASE = `${ORIGIN}/v1`;
const RESPONSES_URL = `${API_BASE}/responses`;
const SESSION_CONTEXT_LIMIT = 270000;
const DEFAULT_OUTPUT_LIMIT = 32768;
const SESSION_SKEW_MS = 60_000;
const CHECKIN_TIMEOUT_MS = 25_000;

class JarvisSiteError extends Error {
  constructor(message, { code = 'error', signIn } = {}) {
    super(message);
    this.name = 'JarvisSiteError';
    this.code = code;
    if (signIn) this.signIn = signIn;
  }
}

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
  if (/^gpt-6(?:[.-]|$)/i.test(id)) efforts.push('max');
  if (id === 'gpt-6.3-astra') efforts.push('persistent');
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

export async function createJarvisAIPlugin(
  input = {}, options = {}, { fetchImpl = fetch, browserLogin, captureLogin } = {},
) {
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

  function requestHeaders(accessToken, referer = `${ORIGIN}/`) {
    return {
      accept: 'application/json',
      'user-agent': userAgent,
      ...CODEX_FINGERPRINT_HEADERS,
      origin: ORIGIN,
      referer,
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
    };
  }

  async function readSiteJson(path, {
    method = 'GET', accessToken, body, signal, referer,
  } = {}) {
    const headers = requestHeaders(accessToken, referer);
    if (body !== undefined) headers['content-type'] = 'application/json';
    let response;
    try {
      response = await fetchImpl(new Request(new URL(path, `${ORIGIN}/`), {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(CHECKIN_TIMEOUT_MS)])
          : AbortSignal.timeout(CHECKIN_TIMEOUT_MS),
      }));
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) {
        throw new JarvisSiteError('JarvisAI 请求已取消', { code: 'cancelled' });
      }
      throw new JarvisSiteError('无法连接 JarvisAI 账户接口');
    }

    const payload = await response.json().catch(() => null);
    const stopped = cyberPolicyResponse(payload, { id: 'jarvisai' }, response.status);
    if (stopped) {
      const result = await stopped.json();
      throw new JarvisSiteError(result?.error?.message ?? 'cyber_policy', { code: 'cyber_policy' });
    }
    if (response.status === 401) {
      throw new JarvisSiteError('JarvisAI 网站登录会话已过期，请重新网页登录', {
        code: 'needs_login', signIn: 'expired',
      });
    }
    if (response.status === 429) {
      const seconds = Number(response.headers.get('retry-after'));
      const wait = Number.isFinite(seconds) && seconds > 0 ? `，请等待 ${seconds} 秒` : '';
      throw new JarvisSiteError(`JarvisAI 账户接口限流${wait}`, { code: 'rate_limited' });
    }
    if (response.status === 403) {
      throw new JarvisSiteError('JarvisAI 账户接口拒绝请求（HTTP 403）；请在浏览器确认登录与 Cloudflare 状态');
    }
    if (!response.ok) {
      throw new JarvisSiteError(`JarvisAI 账户接口请求失败（HTTP ${response.status}）`);
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new JarvisSiteError('JarvisAI 账户接口响应格式异常');
    }
    if (Object.hasOwn(payload, 'code')) {
      if (payload.code !== 0 || payload.data === undefined || payload.data === null) {
        throw new JarvisSiteError(typeof payload.message === 'string'
          ? `JarvisAI 账户接口失败：${payload.message}`
          : 'JarvisAI 账户接口返回失败');
      }
      return payload.data;
    }
    return payload;
  }

  async function refreshSession(auth, signal) {
    if (typeof auth?.refresh !== 'string' || !auth.refresh) {
      throw new JarvisSiteError('JarvisAI 网站登录会话缺少 refresh token，请重新网页登录', {
        code: 'needs_login', signIn: 'expired',
      });
    }
    const data = await readSiteJson('/api/v1/auth/refresh', {
      method: 'POST', accessToken: auth.access, signal,
      referer: `${ORIGIN}/login`,
      body: { refresh_token: auth.refresh },
    });
    const expiresIn = Number(data?.expires_in);
    if (typeof data?.access_token !== 'string' || !data.access_token ||
        typeof data?.refresh_token !== 'string' || !data.refresh_token ||
        !Number.isFinite(expiresIn) || expiresIn <= 0) {
      throw new JarvisSiteError('JarvisAI 会话刷新未返回完整的轮换凭据');
    }
    return {
      access: data.access_token,
      refresh: data.refresh_token,
      expires: Date.now() + expiresIn * 1000,
    };
  }

  async function readProfile(accessToken, signal) {
    const profile = await readSiteJson('/api/v1/user/profile', {
      accessToken, signal, referer: `${ORIGIN}/profile`,
    });
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
      throw new JarvisSiteError('JarvisAI 未返回账户资料');
    }
    const id = profile.id === undefined || profile.id === null ? '' : String(profile.id).trim();
    if (!id) throw new JarvisSiteError('JarvisAI 账户资料缺少账号 ID');
    return profile;
  }

  function validateIdentity(profile, expectedId) {
    const id = String(profile?.id ?? '').trim();
    if (expectedId && id !== String(expectedId)) {
      throw new JarvisSiteError('JarvisAI 会话返回了另一个账号，请重新网页登录', {
        code: 'identity_mismatch', signIn: 'expired',
      });
    }
    const label = [profile?.username, profile?.email]
      .find(value => typeof value === 'string' && value.trim())?.trim();
    return {
      externalId: id,
      identityLabel: (label || `账号 #${id}`).slice(0, 64),
    };
  }

  function accountWithSession(current, session, metadata = {}) {
    return {
      ...current,
      type: 'oauth',
      access: session.access,
      refresh: session.refresh,
      expires: session.expires,
      metadata: { ...(current.metadata ?? {}), ...metadata },
    };
  }

  function accountIdentity(auth) {
    return String(auth?.metadata?.externalId || auth?.accountId || '').trim();
  }

  function ensureLockedAccount(initial, current) {
    const expected = accountIdentity(initial);
    const actual = accountIdentity(current);
    if (!expected || !actual || expected !== actual) {
      throw new JarvisSiteError('JarvisAI 账号在操作期间发生变化；请重新加载该供应商后再试', {
        code: 'account_changed',
      });
    }
  }

  async function saveAccount(current, patch) {
    const authClient = input?.client?.auth;
    if (typeof authClient?.set !== 'function') {
      throw new JarvisSiteError('Magpie 宿主不支持保存 JarvisAI 会话');
    }
    const updated = {
      ...current,
      ...patch,
      metadata: { ...(current.metadata ?? {}), ...(patch.metadata ?? {}) },
    };
    await authClient.set({ path: { id: 'jarvisai' }, body: updated });
    return updated;
  }

  async function withFreshAccount(initial, signal, work) {
    const authClient = input?.client?.auth;
    const execute = async latest => {
      let current = latest;
      if (!current) {
        throw new JarvisSiteError('JarvisAI 网站登录会话不存在，请重新网页登录', {
          code: 'needs_login', signIn: 'expired',
        });
      }
      ensureLockedAccount(initial, current);
      if (current.type !== 'oauth' || !current.refresh) {
        throw new JarvisSiteError('JarvisAI 网站登录会话不存在，请重新网页登录', {
          code: 'needs_login', signIn: 'expired',
        });
      }
      let verifiedProfile;
      if (typeof current.access !== 'string' || !current.access ||
          !Number.isFinite(Number(current.expires)) ||
          Number(current.expires) <= Date.now() + SESSION_SKEW_MS) {
        if (typeof authClient?.set !== 'function') {
          throw new JarvisSiteError('Magpie 宿主不支持保存轮换后的 JarvisAI 会话');
        }
        const session = await refreshSession(current, signal);
        const rotated = accountWithSession(current, session);
        try {
          verifiedProfile = await readProfile(session.access, signal);
          const identity = validateIdentity(verifiedProfile, accountIdentity(current));
          current = accountWithSession(rotated, session, {
            externalId: identity.externalId,
            identityLabel: identity.identityLabel,
          });
        } catch (error) {
          // Refresh tokens rotate on success. Preserve the newly issued pair
          // after a transient profile failure so the spent token is not lost.
          // A confirmed identity mismatch is the one case where we must not
          // attach the new session to this account.
          if (error?.code === 'identity_mismatch') throw error;
          await authClient.set({ path: { id: 'jarvisai' }, body: rotated });
          throw error;
        }
        await authClient.set({ path: { id: 'jarvisai' }, body: current });
      }
      const persist = async metadata => {
        current = await saveAccount(current, {
          metadata: { ...(current.metadata ?? {}), ...metadata },
        });
        return current;
      };
      return work(current, persist, verifiedProfile);
    };

    if (typeof authClient?.lock === 'function') {
      return authClient.lock({ path: { id: 'jarvisai' } }, execute);
    }
    if (typeof initial?.access === 'string' && initial.access &&
        Number(initial.expires) > Date.now() + SESSION_SKEW_MS) {
      return execute(initial);
    }
    throw new JarvisSiteError('Magpie 宿主不支持安全续期 JarvisAI 网站会话');
  }

  function formatBalance(value) {
    const balance = typeof value === 'number' || (typeof value === 'string' && value.trim())
      ? Number(value)
      : NaN;
    if (!Number.isFinite(balance) || balance < 0) {
      throw new JarvisSiteError('JarvisAI 未返回可确认的 USD 余额');
    }
    return {
      balance,
      text: `${balance.toFixed(2)} USD`,
    };
  }

  function siteDay(status) {
    const reported = String(status?.checkin?.today ?? '');
    if (/^\d{8}$/.test(reported)) return reported;
    throw new JarvisSiteError('JarvisAI 签到状态缺少可确认的站点日期');
  }

  async function readPerksStatus(accessToken, signal) {
    const status = await readSiteJson('/perks/api/status', {
      accessToken, signal, referer: `${ORIGIN}/perks/`,
    });
    if (!status || typeof status !== 'object' || !status.checkin || typeof status.checkin !== 'object') {
      throw new JarvisSiteError('JarvisAI 签到状态响应格式异常');
    }
    return status;
  }

  async function usage(getAuth, _provider, { signal } = {}) {
    const auth = await getAuth().catch(() => undefined);
    if (auth?.type !== 'oauth' || !auth.refresh) {
      return {
        plan: 'Codex（GPT）模型 API Key',
        windows: [{ name: '账户余额', display: '添加 JarvisAI 网页登录账号后可查询', aside: true }],
      };
    }
    try {
      return await withFreshAccount(auth, signal, async (current, persist, verifiedProfile) => {
        const profile = verifiedProfile ?? await readProfile(current.access, signal);
        const identity = validateIdentity(profile, current.metadata?.externalId ?? current.accountId);
        if (current.metadata?.identityLabel !== identity.identityLabel &&
            typeof input?.client?.auth?.set === 'function') {
          await persist({
            externalId: identity.externalId,
            identityLabel: identity.identityLabel,
          });
        }
        const amount = formatBalance(profile.balance);
        return {
          user: identity.identityLabel,
          plan: 'JarvisAI',
          balance: amount.text,
          windows: [{ name: '账户余额', balance: amount.balance, unit: 'USD' }],
        };
      });
    } catch (error) {
      return {
        ...(error?.signIn ? { signIn: error.signIn } : {}),
        error: String(error?.message ?? 'JarvisAI 余额查询失败'),
        windows: [],
      };
    }
  }

  async function checkin(getAuth, _provider, { signal } = {}) {
    const auth = await getAuth().catch(() => undefined);
    if (auth?.type !== 'oauth' || !auth.refresh) {
      return {
        outcome: 'inactive',
        message: '模型 API Key 账号不能签到；请添加 JarvisAI 网页登录账号',
      };
    }
    const authClient = input?.client?.auth;
    if (typeof authClient?.lock !== 'function' || typeof authClient?.set !== 'function') {
      return { outcome: 'failed', message: 'Magpie 宿主不支持安全保存 JarvisAI 签到状态' };
    }

    try {
      return await withFreshAccount(auth, signal, async (current, persist, verifiedProfile) => {
        const profile = verifiedProfile ?? await readProfile(current.access, signal);
        const identity = validateIdentity(profile, current.metadata?.externalId ?? current.accountId);
        const before = await readPerksStatus(current.access, signal);
        if (before.user?.id !== undefined && before.user?.id !== null) {
          validateIdentity(before.user, identity.externalId);
        }
        if (before.user?.banned) {
          return { outcome: 'inactive', message: 'JarvisAI 账号当前不可签到，请先检查网站状态' };
        }
        if (typeof before.checkin.done !== 'boolean') {
          throw new JarvisSiteError('JarvisAI 签到状态缺少签到标记');
        }
        const today = siteDay(before);
        if (before.checkin.done) {
          if (current.metadata?.pendingCheckinDate === today) {
            await persist({ lastCheckinDate: today, pendingCheckinDate: null });
          }
          return { outcome: 'done', message: 'JarvisAI 今天已经签到' };
        }
        if (current.metadata?.lastCheckinDate === today) {
          return { outcome: 'done', message: 'JarvisAI 今天的签到已确认，不会再次提交' };
        }
        if (current.metadata?.pendingCheckinDate === today) {
          return {
            outcome: 'failed',
            message: 'JarvisAI 今天已有一次签到提交但结果未确认；为避免重复领取，本日不会再次提交，请先查看网站状态',
          };
        }

        await persist({ pendingCheckinDate: today });
        const submitted = await readSiteJson('/perks/api/checkin', {
          method: 'POST', accessToken: current.access, signal, referer: `${ORIGIN}/perks/`,
        });
        const after = await readPerksStatus(current.access, signal);
        if (after.user?.id !== undefined && after.user?.id !== null) {
          validateIdentity(after.user, identity.externalId);
        }
        if (siteDay(after) !== today || after.checkin.done !== true) {
          return {
            outcome: 'failed',
            message: 'JarvisAI 已提交签到，但网站尚未确认；本日不会自动重试，请先查看签到页',
          };
        }

        await persist({ lastCheckinDate: today, pendingCheckinDate: null });
        const reportedAmount = Number(submitted?.amount);
        if (Number.isFinite(reportedAmount) && reportedAmount > 0) {
          return { outcome: 'claimed', credit: reportedAmount };
        }
        const cap = Number(submitted?.cap);
        return {
          outcome: 'done',
          message: submitted?.capped && Number.isFinite(cap) && cap > 0
            ? `JarvisAI 今天已签到，余额已达 ${cap.toFixed(2)} USD 上限，没有新增额度`
            : 'JarvisAI 今天已确认签到，站点未返回到账金额',
        };
      });
    } catch (error) {
      if (error?.signIn === 'expired') throw error;
      return {
        outcome: 'failed',
        message: String(error?.message ?? 'JarvisAI 签到失败，请查看网站状态后再操作'),
        ...(error?.signIn ? { signIn: error.signIn } : {}),
      };
    }
  }

  async function websiteLogin(values, { signal } = {}) {
    if (typeof browserLogin !== 'function' || typeof captureLogin !== 'function') {
      return { type: 'failed', error: 'Magpie 未提供网页登录能力' };
    }
    let key;
    try {
      key = apiKey(values?.apiKey);
      await readModels(key, signal);
    } catch (error) {
      return { type: 'failed', error: error.message };
    }

    let session;
    try {
      session = await browserLogin(`${ORIGIN}/login`, { targetPrefix: `${ORIGIN}/` });
    } catch (error) {
      return { type: 'failed', error: String(error?.message ?? '无法打开 JarvisAI 登录窗口') };
    }
    if (!Number.isFinite(Number(session?.port)) || Number(session.port) <= 0 ||
        typeof session?.close !== 'function') {
      await session?.close?.();
      return { type: 'failed', error: 'JarvisAI 登录窗口未能启动' };
    }

    let capture
    try {
      capture = Promise.resolve(captureLogin(session, { origin: ORIGIN, timeoutMs: 5 * 60 * 1000 }))
      // The capture starts while the user is completing Cloudflare and website login.
      // Attach a handler now so an early browser/CDP failure cannot become unhandled.
      capture.catch(() => {})
    } catch (error) {
      await session.close()
      return { type: 'failed', error: String(error?.message ?? 'JarvisAI 登录监听启动失败') }
    }

    return {
      url: '',
      instructions: '在刚打开的浏览器里完成 Cloudflare 验证和 JarvisAI 登录，已登录会自动复用；成功后插件会保存网站会话和模型 Key。',
      method: 'auto',
      opened: true,
      callback: async () => {
        try {
          const found = await capture;
          if (!found?.accessToken || !found?.refreshToken || !Number.isFinite(found.expiresAt) || found.expiresAt <= 0) {
            return { type: 'failed', error: 'JarvisAI 登录未返回完整会话，请重新登录' };
          }
          const profile = await readProfile(found.accessToken);
          const identity = validateIdentity(profile);
          return {
            type: 'success',
            access: found.accessToken,
            refresh: found.refreshToken,
            expires: found.expiresAt,
            accountId: identity.externalId,
            metadata: {
              modelKey: key,
              externalId: identity.externalId,
              identityLabel: identity.identityLabel,
              email: typeof found.email === 'string' ? found.email : undefined,
            },
          };
        } catch (error) {
          return { type: 'failed', error: String(error?.message ?? 'JarvisAI 登录确认失败').slice(0, 500) };
        } finally {
          await session.close?.();
        }
      },
    };
  }

  const methods = [
    {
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
    },
    ...(typeof browserLogin === 'function' ? [{
      id: 'web',
      type: 'oauth',
      label: 'JarvisAI 网页登录（模型、余额与签到）',
      prompts: [{
        type: 'password',
        key: 'apiKey',
        message: '请粘贴 JarvisAI 控制台中 Codex（GPT）分组的 API Key',
      }],
      async authorize(values, context = {}) {
        return websiteLogin(values, context);
      },
    }] : []),
  ];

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
      usage,
      checkin,
      async refresh(auth) {
        if (auth?.type !== 'oauth' || !auth.refresh) return {};
        const session = await refreshSession(auth);
        try {
          const profile = await readProfile(session.access);
          const identity = validateIdentity(profile, accountIdentity(auth));
          return {
            ...session,
            accountId: identity.externalId,
            metadata: {
              ...(auth.metadata ?? {}),
              externalId: identity.externalId,
              identityLabel: identity.identityLabel,
            },
          };
        } catch (error) {
          if (error?.code === 'identity_mismatch' || error?.code === 'cyber_policy') throw error;
          // The host owns the renewal lock and will save these rotated tokens.
          // Balance and check-in paths always verify the account before use.
          return session;
        }
      },
      async loader(getAuth) {
        const initial = await getAuth();
        const initialKey = initial?.key ?? initial?.metadata?.modelKey;
        if (!initialKey) return {};
        const key = apiKey(initialKey);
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
            const current = await getAuth();
            headers.set('authorization', `Bearer ${apiKey(current?.key ?? current?.metadata?.modelKey)}`);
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
        const key = auth?.key ?? auth?.metadata?.modelKey;
        if (!key) return {};
        return readModels(apiKey(key), signal);
      },
    },
  };
}
