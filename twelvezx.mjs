import { CODEX_FINGERPRINT_HEADERS, resolveBlindUserAgent } from './ua.mjs';
import { cyberPolicyResponse } from './cyber-policy.mjs';
import { createTwelveZXModels } from './twelvezx-models.mjs';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const ORIGIN = 'https://api.12zx.net';
const REQUEST_TIMEOUT_MS = 20_000;
const SESSION_SKEW_MS = 60_000;
const ACCESS_TOKEN_FALLBACK_TTL_MS = 10 * 60_000;

class TwelveZXError extends Error {
  constructor(message, { code = 'error', signIn } = {}) {
    super(message);
    this.name = 'TwelveZXError';
    this.code = code;
    if (signIn) this.signIn = signIn;
  }
}

function siteDay() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(Date.now())).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function identity(auth) {
  return String(auth?.metadata?.externalId || auth?.accountId || '').trim();
}

function jwtExpiresAt(token) {
  const payload = String(token ?? '').split('.')[1];
  if (!payload) return 0;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const expiresAt = Number(claims?.exp) * 1000;
    return Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : 0;
  } catch {
    return 0;
  }
}

function accessExpiry(token, data = {}, fallbackTtlMs = ACCESS_TOKEN_FALLBACK_TTL_MS) {
  const explicit = Number(data?.access_expires_at);
  const explicitMs = explicit > 1e12 ? explicit : explicit * 1000;
  if (Number.isFinite(explicitMs) && explicitMs > Date.now()) return explicitMs;

  const expiresIn = Number(data?.expires_in);
  if (Number.isFinite(expiresIn) && expiresIn > 0) return Date.now() + expiresIn * 1000;

  return jwtExpiresAt(token) || (fallbackTtlMs > 0 ? Date.now() + fallbackTtlMs : 0);
}

function validateIdentity(user, expectedId) {
  const actualId = String(user?.id ?? '').trim();
  if (!actualId || !expectedId || actualId !== String(expectedId)) {
    throw new TwelveZXError('12ZX 会话返回了其他账号，请重新网页登录', {
      code: 'identity_mismatch', signIn: 'expired',
    });
  }
  const label = [user.username, user.email]
    .find(value => typeof value === 'string' && value.trim())?.trim();
  return {
    externalId: actualId,
    identityLabel: (label || `账号 #${actualId}`).slice(0, 64),
  };
}

function rotatedCookie(headers) {
  const values = typeof headers?.getSetCookie === 'function'
    ? headers.getSetCookie()
    : [headers?.get?.('set-cookie')].filter(Boolean);
  for (const value of values) {
    const match = String(value).match(/(?:^|[,;\s])new_api_refresh=([^;,\s]+)/);
    if (match?.[1]) return match[1];
  }
  return '';
}

export async function createTwelveZXPlugin(
  input = {}, options = {}, { fetchImpl = fetch, browserLogin, captureLogin } = {},
) {
  const userAgent = resolveBlindUserAgent(options?.userAgent);
  const modelApi = createTwelveZXModels({ fetchImpl, userAgent, contextWindow: options?.twelvezxContext });
  const directory = String(input?.directory ?? input?.worktree ?? '').trim();
  const checkinDirectory = directory ? join(directory, 'twelvezx-checkins') : '';
  const attemptedDays = new Set();

  function attemptPath(accountId, day) {
    return join(checkinDirectory, `${encodeURIComponent(accountId)}-${day}.attempt`);
  }

  async function attemptedCheckin(accountId, day) {
    if (!checkinDirectory) return attemptedDays.has(`${accountId}:${day}`);
    try {
      await stat(attemptPath(accountId, day));
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      throw new TwelveZXError('无法读取 12ZX 签到提交记录，本次未提交');
    }
  }

  async function reserveCheckin(accountId, day) {
    if (!checkinDirectory) {
      const key = `${accountId}:${day}`;
      if (attemptedDays.has(key)) return false;
      attemptedDays.add(key);
      return true;
    }
    try {
      await mkdir(checkinDirectory, { recursive: true });
      // Keep the attempt separate from credentials: signing in again replaces
      // the host account, but must not permit another uncertain submission.
      await writeFile(attemptPath(accountId, day), '', {
        encoding: 'utf8', flag: 'wx', mode: 0o600,
      });
      return true;
    } catch (error) {
      if (error?.code === 'EEXIST') return false;
      throw new TwelveZXError('无法保存 12ZX 签到提交记录，本次未提交');
    }
  }

  async function releaseCheckin(accountId, day) {
    const key = `${accountId}:${day}`;
    attemptedDays.delete(key);
    if (!checkinDirectory) return;
    await rm(attemptPath(accountId, day), { force: true }).catch(() => {});
  }

  function requestHeaders({ access, cookie, referer = `${ORIGIN}/` } = {}) {
    return {
      accept: 'application/json',
      'user-agent': userAgent,
      ...CODEX_FINGERPRINT_HEADERS,
      origin: ORIGIN,
      referer,
      ...(access ? { authorization: access } : {}),
      ...(cookie ? { cookie } : {}),
    };
  }

  async function readResponse(path, {
    method = 'GET', access, cookie, body, signal, referer,
  } = {}) {
    const headers = requestHeaders({ access, cookie, referer });
    if (body !== undefined) headers['content-type'] = 'application/json';
    let response;
    try {
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      response = await fetchImpl(new Request(new URL(path, `${ORIGIN}/`), {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      }));
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') {
        throw new TwelveZXError('12ZX 请求已取消', { code: 'cancelled' });
      }
      throw new TwelveZXError('无法连接 12ZX 账户接口');
    }

    const payload = await response.json().catch(() => null);
    const stopped = cyberPolicyResponse(payload, { id: 'twelvezx' }, response.status);
    if (stopped) {
      throw new TwelveZXError('cyber_policy: 请求已终止，等待用户明确指示。', { code: 'cyber_policy' });
    }
    if (response.status === 401) {
      throw new TwelveZXError('12ZX 登录会话已过期，请重新网页登录', {
        code: 'needs_login', signIn: 'expired',
      });
    }
    if (response.status === 403 && /captcha|turnstile|验证码|安全验证/i.test(
      String(payload?.message ?? payload?.error?.message ?? ''),
    )) {
      throw new TwelveZXError('12ZX 需要网站安全验证，请先在浏览器完成验证', { code: 'captcha' });
    }
    if (!response.ok) {
      throw new TwelveZXError(`12ZX 账户接口请求失败（HTTP ${response.status}）`, {
        code: response.status === 429 ? 'rate_limited' : 'http_error',
      });
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new TwelveZXError('12ZX 账户接口响应格式异常');
    }
    if (payload.success === false) {
      if (/captcha|turnstile|验证码|安全验证/i.test(String(payload.message ?? ''))) {
        throw new TwelveZXError('12ZX 需要网站安全验证，请先在浏览器完成验证', { code: 'captcha' });
      }
      throw new TwelveZXError(typeof payload.message === 'string'
        ? `12ZX 账户接口失败：${payload.message.slice(0, 160)}`
        : '12ZX 账户接口返回失败');
    }
    if (payload.success !== true) {
      throw new TwelveZXError('12ZX 账户接口响应缺少成功标记');
    }
    return { data: payload.data, headers: response.headers };
  }

  async function readJson(path, options) {
    return (await readResponse(path, options)).data;
  }

  async function readCheckin(access, signal) {
    const requestedDay = siteDay();
    const status = await readJson('/api/user/checkin', {
      access, signal, referer: `${ORIGIN}/dashboard`,
    });
    const responseDay = siteDay();
    if (requestedDay !== responseDay) {
      throw new TwelveZXError('12ZX 签到日期在读取期间发生变化，请重新读取今日状态', { code: 'day_changed' });
    }
    if (typeof status?.enabled !== 'boolean' || typeof status?.today_checked_in !== 'boolean') {
      throw new TwelveZXError('12ZX 签到状态缺少签到标记');
    }
    const today = responseDay;
    const records = Array.isArray(status.records) ? status.records : [];
    const hasTodayRecord = records.some(record => {
      const date = String(record?.checkin_date ?? '').slice(0, 10);
      return date === today;
    });
    return {
      enabled: status.enabled,
      checked: status.today_checked_in,
      conflict: !status.today_checked_in && hasTodayRecord,
      today,
    };
  }

  async function readSelf(access, signal) {
    const user = await readJson('/api/user/self', {
      access, signal, referer: `${ORIGIN}/dashboard`,
    });
    if (!user || typeof user !== 'object' || Array.isArray(user) || user.id === undefined || user.id === null) {
      throw new TwelveZXError('12ZX 账户资料缺少账号 ID');
    }
    return user;
  }

  async function refreshSession(auth, signal) {
    if (typeof auth?.refresh !== 'string' || !auth.refresh) {
      throw new TwelveZXError('12ZX 登录会话缺少 refresh cookie，请重新网页登录', {
        code: 'needs_login', signIn: 'expired',
      });
    }
    const { data, headers } = await readResponse('/api/user/auth/refresh', {
      method: 'POST', signal,
      cookie: `new_api_refresh=${auth.refresh}`,
      referer: `${ORIGIN}/login`,
    });
    const refresh = rotatedCookie(headers);
    if (typeof data?.access_token !== 'string' || !data.access_token || !refresh) {
      throw new TwelveZXError('12ZX 会话续期未返回完整的轮换凭据', {
        code: 'needs_login', signIn: 'expired',
      });
    }
    if (data.user) validateIdentity(data.user, identity(auth));
    return { access: data.access_token, refresh, expires: accessExpiry(data.access_token, data) };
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

  async function saveAccount(current, metadata) {
    const authClient = input?.client?.auth;
    if (typeof authClient?.set !== 'function') {
      throw new TwelveZXError('Magpie 宿主不支持保存 12ZX 签到状态');
    }
    const updated = { ...current, metadata: { ...(current.metadata ?? {}), ...metadata } };
    await authClient.set({ path: { id: 'twelvezx' }, body: updated });
    return updated;
  }

  async function withFreshAccount(initial, signal, work) {
    const authClient = input?.client?.auth;
    const execute = async latest => {
      let current = latest;
      const expectedId = identity(initial);
      if (!expectedId || !current || identity(current) !== expectedId) {
        throw new TwelveZXError('12ZX 账号在操作期间发生变化，请重新加载供应商', { code: 'account_changed' });
      }
      if (current.type !== 'oauth' || (!current.access && !current.refresh)) {
        throw new TwelveZXError('12ZX 网页登录会话不存在，请重新网页登录', {
          code: 'needs_login', signIn: 'expired',
        });
      }

      const expires = Number(current.expires);
      const hasExpiry = Number.isFinite(expires) && expires > 0;
      if (!current.refresh) {
        if (!current.access || (hasExpiry && expires <= Date.now())) {
          throw new TwelveZXError('12ZX 登录令牌已过期，请重新打开网页登录', {
            code: 'needs_login', signIn: 'expired',
          });
        }
      }

      let verifiedUser;
      if (current.refresh && (!current.access || !hasExpiry ||
          expires <= Date.now() + SESSION_SKEW_MS)) {
        if (typeof authClient?.set !== 'function') {
          throw new TwelveZXError('Magpie 宿主不支持保存轮换后的 12ZX 会话');
        }
        const session = await refreshSession(current, signal);
        const rotated = accountWithSession(current, session);
        try {
          verifiedUser = await readSelf(session.access, signal);
          const checked = validateIdentity(verifiedUser, expectedId);
          current = accountWithSession(rotated, session, checked);
        } catch (error) {
          if (error?.code === 'identity_mismatch') throw error;
          await authClient.set({ path: { id: 'twelvezx' }, body: rotated });
          throw error;
        }
        await authClient.set({ path: { id: 'twelvezx' }, body: current });
      }
      const persist = async metadata => {
        current = await saveAccount(current, metadata);
        return current;
      };
      return work(current, persist, verifiedUser);
    };

    return authClient.lock({ path: { id: 'twelvezx' } }, execute);
  }

  async function checkin(getAuth, _provider, { signal } = {}) {
    const auth = await getAuth().catch(() => undefined);
    if (auth?.type !== 'oauth' || (!auth.access && !auth.refresh)) {
      return { outcome: 'inactive', message: '请先添加 12ZX 网页登录账号' };
    }
    if (typeof input?.client?.auth?.lock !== 'function' || typeof input?.client?.auth?.set !== 'function') {
      return { outcome: 'failed', message: 'Magpie 宿主不支持安全保存 12ZX 签到状态' };
    }

    try {
      return await withFreshAccount(auth, signal, async (current, persist, knownUser) => {
        const user = knownUser ?? await readSelf(current.access, signal);
        const checkedIdentity = validateIdentity(user, identity(current));
        const siteStatus = await readJson('/api/status', { signal });
        if (typeof siteStatus?.checkin_enabled !== 'boolean') {
          throw new TwelveZXError('12ZX 网站没有返回签到开关状态');
        }
        if (!siteStatus.checkin_enabled) {
          return { outcome: 'inactive', message: '12ZX 网站当前未开放签到' };
        }

        const before = await readCheckin(current.access, signal);
        const today = before.today;
        if (!before.enabled) {
          return { outcome: 'inactive', message: '12ZX 账户当前未开放签到' };
        }
        if (before.conflict) {
          return {
            outcome: 'failed',
            message: '12ZX 网站状态与同日签到记录不一致；为避免重复领取，本次未提交，请核对网站记录',
          };
        }
        if (before.checked) {
          await reserveCheckin(checkedIdentity.externalId, today);
          if (siteDay() !== today) {
            return { outcome: 'failed', message: '12ZX 签到日期已变化，请重新读取今日状态' };
          }
          if (current.metadata?.pendingCheckinDate === today || current.metadata?.lastCheckinDate !== today) {
            await persist({ lastCheckinDate: today, pendingCheckinDate: null, ...checkedIdentity });
          }
          return { outcome: 'done', message: '12ZX 今天已经签到' };
        }
        if (current.metadata?.pendingCheckinDate === today) {
          return {
            outcome: 'failed',
            message: '12ZX 今天的签到提交结果尚未确认；为避免重复领取，本日不会再次提交，请先查看网站状态',
          };
        }
        if (current.metadata?.lastCheckinDate === today) {
          return {
            outcome: 'failed',
            message: '12ZX 网站尚未确认本地记录的今日签到；本次未提交，请先核对网站记录',
          };
        }
        if (await attemptedCheckin(checkedIdentity.externalId, today)) {
          return {
            outcome: 'failed',
            message: '12ZX 今天已有签到提交记录；为避免重复领取，本日不会再次提交，请先查看网站状态',
          };
        }

        if (siteDay() !== today) {
          return { outcome: 'failed', message: '12ZX 签到日期已变化，请重新读取今日状态' };
        }
        if (!await reserveCheckin(checkedIdentity.externalId, today)) {
          return { outcome: 'failed', message: '12ZX 今天已有签到提交记录；为避免重复领取，本日不会再次提交，请先查看网站状态' };
        }
        if (siteDay() !== today) {
          await releaseCheckin(checkedIdentity.externalId, today);
          return { outcome: 'failed', message: '12ZX 签到日期已变化，尚未提交，请重新读取今日状态' };
        }
        try {
          await persist({ pendingCheckinDate: today, ...checkedIdentity });
        } catch (error) {
          await releaseCheckin(checkedIdentity.externalId, today);
          throw error;
        }
        if (siteDay() !== today) {
          await releaseCheckin(checkedIdentity.externalId, today);
          return { outcome: 'failed', message: '12ZX 签到日期在保存期间发生变化，尚未提交，请重新读取今日状态' };
        }
        let submitted;
        try {
          submitted = await readJson('/api/user/checkin', {
            method: 'POST', access: current.access, signal,
            referer: `${ORIGIN}/dashboard`,
          });
        } catch (error) {
          if (error?.code === 'captcha') {
            return { outcome: 'captcha', message: '请在 12ZX 官网完成安全验证并手动签到；返回 Magpie 后读取网站状态，本日不会重复提交' };
          }
          if (error?.code === 'cyber_policy' || error?.signIn === 'expired') throw error;
          throw new TwelveZXError(
            '12ZX 签到提交结果待确认；为避免重复领取，本日不会再次提交，请先查看网站状态',
            { code: 'submission_uncertain' },
          );
        }
        let after;
        try {
          after = await readCheckin(current.access, signal);
        } catch (error) {
          if (error?.code === 'cyber_policy' || error?.signIn === 'expired') throw error;
          throw new TwelveZXError(
            '12ZX 已提交签到，但确认结果待核实；为避免重复领取，本日不会再次提交，请先查看网站状态',
            { code: 'submission_uncertain' },
          );
        }
        if (after.today !== today || !after.checked) {
          return {
            outcome: 'failed',
            message: '12ZX 已提交签到，但网站尚未确认；本日不会自动重试，请先查看签到记录',
          };
        }

        await persist({ lastCheckinDate: today, pendingCheckinDate: null });
        const awarded = Number(submitted?.amount_awarded);
        return {
          outcome: 'claimed',
          message: Number.isFinite(awarded) && awarded > 0
            ? `12ZX 签到已确认，奖励 ${awarded} 额度单位`
            : '12ZX 签到已确认，网站未返回奖励数值',
        };
      });
    } catch (error) {
      if (error?.signIn === 'expired' || error?.code === 'cyber_policy') throw error;
      if (error?.code === 'captcha') {
        return { outcome: 'captcha', message: '请在 12ZX 官网完成安全验证并手动签到；返回 Magpie 后读取网站状态，本日不会重复提交' };
      }
      return { outcome: 'failed', message: String(error?.message ?? '12ZX 签到失败') };
    }
  }

  async function usage(getAuth, _provider, { signal } = {}) {
    const auth = await getAuth().catch(() => undefined);
    if (auth?.type !== 'oauth' || (!auth.access && !auth.refresh)) {
      return {
        plan: '12ZX 模型 API Key',
        windows: [{ name: '账户余额', display: '添加 12ZX 网页登录账号后可查询余额和签到', aside: true }],
      };
    }
    try {
      return await withFreshAccount(auth, signal, async (current, _persist, knownUser) => {
        const user = knownUser ?? await readSelf(current.access, signal);
        const checked = validateIdentity(user, identity(current));
        const status = await readJson('/api/status', { signal });
        const quota = Number(user.quota);
        const quotaPerUnit = Number(status?.quota_per_unit);
        if (user.quota === null || user.quota === undefined || !Number.isFinite(quota) || quota < 0 ||
            status?.quota_per_unit === null || status?.quota_per_unit === undefined ||
            !Number.isFinite(quotaPerUnit) || quotaPerUnit <= 0) {
          throw new TwelveZXError('12ZX 未返回可确认的余额或额度换算比例');
        }
        const balance = quota / quotaPerUnit;
        if (!Number.isFinite(balance)) throw new TwelveZXError('12ZX 余额数值异常');
        return {
          user: checked.identityLabel, plan: '12ZX',
          balance: `${balance.toFixed(2)} USD`,
          windows: [{ name: '账户余额', balance, unit: 'USD' }],
        };
      });
    } catch (error) {
      if (error?.code === 'cyber_policy') throw error;
      return {
        ...(error?.signIn ? { signIn: error.signIn } : {}),
        error: String(error?.message ?? '12ZX 余额查询失败'), windows: [],
      };
    }
  }

  async function websiteLogin(values, { signal: startSignal } = {}) {
    const cancelled = { type: 'failed', error: '12ZX 网页登录已取消' };
    if (startSignal?.aborted) return cancelled;
    if (typeof browserLogin !== 'function' || typeof captureLogin !== 'function') {
      return { type: 'failed', error: 'Magpie 未提供 12ZX 网页登录能力' };
    }
    let modelKey;
    try {
      if (String(values?.apiKey ?? '').trim()) modelKey = modelApi.validateKey(values.apiKey);
      if (modelKey) await modelApi.models({}, { auth: { key: modelKey }, signal: startSignal });
    } catch (error) {
      return { type: 'failed', error: error.message };
    }
    let session;
    try {
      session = await browserLogin(`${ORIGIN}/login`, { targetPrefix: `${ORIGIN}/` });
    } catch (error) {
      return { type: 'failed', error: String(error?.message ?? '无法打开 12ZX 登录窗口') };
    }
    if (!Number.isFinite(Number(session?.port)) || Number(session.port) <= 0 ||
        typeof session?.close !== 'function') {
      await session?.close?.();
      return { type: 'failed', error: '12ZX 登录窗口未能启动' };
    }
    // Magpie gives authorize and callback different signals. Either may end this window.
    const controller = new AbortController();
    const signal = startSignal ? AbortSignal.any([startSignal, controller.signal]) : controller.signal;
    let closing;
    function close() {
      signal.removeEventListener('abort', close);
      return closing ??= Promise.resolve().then(() => session.close());
    }
    if (signal.aborted) {
      await close();
      return cancelled;
    }
    signal.addEventListener('abort', close, { once: true });
    let capture;
    try {
      // Clean up even when Magpie never requests the callback. Keep the original
      // failure available to a late callback without an unhandled rejection.
      capture = Promise.resolve(captureLogin(session, {
        origin: ORIGIN, timeoutMs: 5 * 60 * 1000, signal,
      })).finally(close);
      capture.catch(() => {});
    } catch (error) {
      await close();
      return { type: 'failed', error: String(error?.message ?? '12ZX 登录监听启动失败') };
    }
    return {
      url: '',
      instructions: '在新打开的浏览器窗口里登录 12ZX；若网站要求 Cloudflare 或验证码，请按网页提示手动完成。成功后会保存签到会话。',
      method: 'auto',
      opened: true,
      callback: async (_code, { signal: callbackSignal } = {}) => {
        const cancel = () => controller.abort();
        if (callbackSignal?.aborted) cancel();
        else callbackSignal?.addEventListener('abort', cancel, { once: true });
        try {
          if (signal.aborted) return cancelled;
          const found = await capture;
          if (signal.aborted) return cancelled;
          if (!found?.accessToken) {
            return { type: 'failed', error: '12ZX 登录没有返回完整的会话，请重新登录' };
          }
          const user = await readSelf(found.accessToken, signal);
          if (signal.aborted) return cancelled;
          const checked = validateIdentity(user, String(found.user?.id ?? user.id).trim());
          const expires = Number.isFinite(found.expiresAt) && found.expiresAt > 0
            ? found.expiresAt
            : accessExpiry(found.accessToken, {}, found.refreshToken ? ACCESS_TOKEN_FALLBACK_TTL_MS : 0);
          if (expires > 0 && expires <= Date.now()) {
            return { type: 'failed', error: '12ZX 登录令牌已过期，请重新打开网页登录' };
          }
          return {
            type: 'success',
            access: found.accessToken,
            refresh: found.refreshToken ?? '',
            expires,
            accountId: checked.externalId,
            metadata: { ...checked, ...(modelKey ? { modelKey } : {}) },
          };
        } catch (error) {
          return { type: 'failed', error: String(error?.message ?? '12ZX 登录确认失败').slice(0, 500) };
        } finally {
          callbackSignal?.removeEventListener('abort', cancel);
          await close();
        }
      },
    };
  }

  return {
    async config(config) {
      config.provider ??= {};
      config.provider.twelvezx = {
        ...config.provider.twelvezx,
        name: '12ZX',
        npm: '@ai-sdk/openai',
        api: `${ORIGIN}/v1`,
        models: {},
      };
    },
    auth: {
      provider: 'twelvezx',
      rotating: true,
      methods: typeof browserLogin === 'function' ? [{
        id: 'web',
        type: 'oauth',
        label: '12ZX 网页登录（余额、签到，可配对模型 Key）',
        prompts: [{
          type: 'password', key: 'apiKey',
          message: '可选：填写 12ZX 控制台的模型 API Key；留空仅查询余额与签到',
        }],
        authorize: websiteLogin,
      }, modelApi.method] : [modelApi.method],
      usage,
      loader: modelApi.loader,
      checkin,
      async refresh(auth) {
        if (auth?.type !== 'oauth') return {};
        if (!auth.refresh) {
          if (auth.access && (!Number(auth.expires) || Number(auth.expires) > Date.now())) return {};
          throw new TwelveZXError('12ZX 登录令牌已过期，请重新打开网页登录', {
            code: 'needs_login', signIn: 'expired',
          });
        }
        const session = await refreshSession(auth);
        try {
          const user = await readSelf(session.access);
          const checked = validateIdentity(user, identity(auth));
          return { ...session, accountId: checked.externalId, metadata: { ...(auth.metadata ?? {}), ...checked } };
        } catch (error) {
          if (error?.code === 'identity_mismatch' || error?.code === 'cyber_policy' || error?.signIn === 'expired') {
            throw error;
          }
          // The refresh cookie rotates on success; let Magpie persist it even if
          // a temporary profile failure prevents identity refresh.
          return session;
        }
      },
    },
    provider: {
      id: 'twelvezx',
      models: modelApi.models,
    },
  };
}

export const _internal = { siteDay, rotatedCookie, validateIdentity };
