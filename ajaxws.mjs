import { setTimeout as delay } from 'node:timers/promises';
import { openBrowserSession } from './browser.mjs';

const ORIGIN = 'https://ai.ajaxws.xyz';
const CHECKIN_PATH = '/api/user/checkin';
const CYBER_MESSAGE = 'cyber_policy: 请求已终止，等待用户明确指示。';
const NO_MODEL_KEY = 'AjaxWS 账号没有可用模型 API Key；请在网站创建 API Token，或选择“AjaxWS 模型 API Key”添加已有 Key';

class SiteError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    if (code === 'cyber_policy') this.err_type = code;
  }
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function numeric(value) {
  return typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : NaN;
}

function tokenInput(value, label) {
  const token = String(value ?? '').trim();
  if (!token || token.length > 8192 || /[\s{}]/.test(token)) {
    throw new SiteError('invalid_token', `请填写 ${label}，不要粘贴网页会话 JSON`);
  }
  return token;
}

function cyberPolicy(payload) {
  return [payload, payload?.data, payload?.error, payload?.error?.error, payload?.response, payload?.response?.error].some(value =>
    [value?.err_type, value?.type, value?.code].includes('cyber_policy'));
}

function stoppedResponse(message = CYBER_MESSAGE) {
  // Magpie 从 HTTP 错误体提取分类；不转发上游的重试建议。
  return Response.json({
    err_type: 'cyber_policy',
    error: { type: 'cyber_policy', code: 'cyber_policy', err_type: 'cyber_policy', message },
  }, { status: 400 });
}

function siteUrls(options) {
  const address = (value, fallback) => {
    const url = new URL(value ?? fallback);
    const loopback = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !loopback)) {
      throw new Error('AjaxWS 地址必须使用 HTTPS（本机 fixture 可使用 HTTP）');
    }
    return url.href.replace(/\/+$/, '');
  };
  const own = options.sites?.ajaxws ?? {};
  const panel = address(own.panelBaseUrl, ORIGIN);
  if (new URL(panel).pathname !== '/') throw new Error('AjaxWS 面板地址不能带路径');
  const baseUrl = address(own.baseUrl, `${panel}/v1`);
  if (new URL(baseUrl).pathname === '/') throw new Error('AjaxWS 模型地址必须包含模型 API 路径');
  return { panel, baseUrl };
}

function accountIdentity(profile) {
  const id = numeric(profile?.id);
  if (!Number.isSafeInteger(id) || id <= 0) throw new SiteError('invalid_response', 'AjaxWS 未返回有效账号 ID');
  const label = [profile.username, profile.email].find(value => typeof value === 'string' && value.trim());
  return { externalId: String(id), label: label?.trim() ?? `账号 #${id}` };
}

function verifyIdentity(profile, auth) {
  const identity = accountIdentity(profile);
  if (!auth?.metadata?.externalId || identity.externalId !== auth.metadata.externalId) {
    throw new SiteError('needs_login', 'AjaxWS 返回了另一个账号，请重新发起浏览器登录');
  }
  return identity;
}

function quotaDisplay(status) {
  const perUnit = numeric(status.quota_per_unit);
  if (!Number.isFinite(perUnit) || perUnit <= 0) throw new SiteError('invalid_response', 'AjaxWS 未返回有效额度换算比例');
  const mode = status.quota_display_type ?? 'USD';
  let factor = 1 / perUnit;
  let unit = 'USD';
  if (mode === 'TOKENS') { factor = 1; unit = 'quota'; }
  if (mode === 'CNY' || mode === 'CUSTOM') {
    const exchange = numeric(mode === 'CNY' ? status.usd_exchange_rate : status.custom_currency_exchange_rate);
    if (!Number.isFinite(exchange) || exchange <= 0) throw new SiteError('invalid_response', 'AjaxWS 未返回有效货币换算比例');
    factor *= exchange;
    unit = mode === 'CNY' ? 'CNY' : status.custom_currency_symbol?.trim();
    if (!unit) throw new SiteError('invalid_response', 'AjaxWS 未返回自定义货币单位');
  } else if (mode !== 'USD' && mode !== 'TOKENS') {
    throw new SiteError('invalid_response', 'AjaxWS 返回了未知的额度显示方式');
  }
  const convert = quota => {
    const number = numeric(quota);
    if (!Number.isFinite(number)) throw new SiteError('invalid_response', 'AjaxWS 额度格式异常');
    return number * factor;
  };
  const format = amount => unit === 'quota' ? `${amount} quota`
    : `${amount.toFixed(Math.abs(amount) > 0 && Math.abs(amount) < 0.01 ? 6 : 2)} ${unit}`;
  return { unit, convert, format };
}

function checkinState(data) {
  if (!record(data) || typeof data.enabled !== 'boolean') {
    throw new SiteError('invalid_response', 'AjaxWS 签到状态格式异常，未提交签到');
  }
  if (!data.enabled) return { enabled: false };
  if (typeof data.stats?.checked_in_today !== 'boolean') {
    throw new SiteError('invalid_response', 'AjaxWS 未返回当天签到状态，未提交签到');
  }
  return { enabled: true, done: data.stats.checked_in_today, min: data.min_quota, max: data.max_quota };
}

function dayKey() {
  // 仅去重本地提交；是否已签到以服务器 checked_in_today 为准。
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format();
}

export async function createAjaxwsPlugin(input = {}, options = {}, dependencies = {}) {
  const site = siteUrls(options);
  const fetchImpl = dependencies.fetchImpl ?? fetch;
  const openBrowser = dependencies.openBrowserSession ?? openBrowserSession;
  const modelEntry = dependencies.modelEntry;
  const activeCheckins = new Map();
  const attempts = new Map();
  const stoppedAccounts = new Set();

  async function callJson(path, { token, method = 'GET', signal, allowArray = false } = {}) {
    let response;
    try {
      response = await fetchImpl(new URL(path, `${site.panel}/`), {
        method,
        headers: { accept: 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
      });
    } catch {
      throw new SiteError(signal?.aborted ? 'cancelled' : 'request_failed', signal?.aborted ? '操作已取消' : 'AjaxWS 请求未确认，已停止');
    }
    let body;
    try { body = await response.json(); } catch { body = undefined; }
    if (cyberPolicy(body)) throw new SiteError('cyber_policy', CYBER_MESSAGE);
    if (response.status === 401) throw new SiteError('needs_login', 'AjaxWS 网页会话已失效，请重新发起浏览器登录');
    const message = typeof body?.message === 'string' ? body.message : '';
    if (/captcha|turnstile|验证码|人机验证/i.test(message)) {
      throw new SiteError('captcha', 'AjaxWS 要求人工验证，请在网站完成签到');
    }
    if (response.status === 403) throw new SiteError('needs_attention', 'AjaxWS 拒绝访问，请在网站处理验证后重新登录');
    if (!response.ok || body?.success !== true) {
      if (/already checked in today|今日已签到|今天已签到/i.test(message)) throw new SiteError('already_done', '今天已签到');
      if (/check-in feature is not enabled|签到功能未启用/i.test(message)) throw new SiteError('inactive', '站点当前未开启签到');
      throw new SiteError('request_failed', 'AjaxWS 请求失败，已停止');
    }
    if (!record(body.data) && !(allowArray && Array.isArray(body.data))) {
      throw new SiteError('invalid_response', 'AjaxWS 响应格式异常');
    }
    return body.data;
  }

  async function discoverModelKey(token, signal) {
    const tokens = [];
    const pageSize = 100;
    for (let page = 1; ; page++) {
      const data = await callJson(`/api/token/?p=${page}&size=${pageSize}`, { token, signal, allowArray: true });
      const items = Array.isArray(data) ? data : data.items;
      const total = record(data) && data.total !== undefined ? numeric(data.total) : undefined;
      if (!Array.isArray(items) || items.some(item => !record(item)) ||
        (total !== undefined && (!Number.isSafeInteger(total) || total < 0))) {
        throw new SiteError('invalid_response', 'AjaxWS API Token 列表格式异常');
      }
      tokens.push(...items);
      if (total === undefined) {
        if (items.length < pageSize) break;
      } else {
        if (tokens.length >= total) break;
        if (!items.length) throw new SiteError('invalid_response', 'AjaxWS API Token 列表不完整');
      }
    }
    const now = Date.now() / 1000;
    const available = tokens.filter(item => item.status === 1 && Number.isSafeInteger(numeric(item.id)) && numeric(item.id) > 0 &&
      (item.expired_time === undefined || numeric(item.expired_time) === -1 || numeric(item.expired_time) > now));
    available.sort((a, b) => Number(b.group === 'default') - Number(a.group === 'default'));
    for (const item of available) {
      // 列表 Key 可能被遮罩；只采纳同一账号详情接口返回的完整 Key。
      const detail = await callJson(`/api/token/${numeric(item.id)}`, { token, signal });
      const key = typeof detail.key === 'string' ? detail.key.trim() : '';
      if (!key || /[*…]|\.{3}/.test(key)) continue;
      try { return tokenInput(key, 'AjaxWS 模型 API Key'); }
      catch { /* 无效详情不作为模型凭据，继续检查其他启用 Token。 */ }
    }
    return undefined;
  }

  async function readModels(key, signal) {
    let response;
    try {
      response = await fetchImpl(`${site.baseUrl}/models`, {
        headers: { accept: 'application/json', authorization: `Bearer ${key}` }, redirect: 'error',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
      });
    } catch {
      throw new SiteError(signal?.aborted ? 'cancelled' : 'request_failed', signal?.aborted ? '操作已取消' : 'AjaxWS 模型目录请求未确认，已停止');
    }
    let body;
    try { body = await response.json(); } catch { body = undefined; }
    if (cyberPolicy(body)) throw new SiteError('cyber_policy', CYBER_MESSAGE);
    if (response.status === 401) throw new SiteError('needs_login', 'AjaxWS 模型 API Key 已失效，请更新 Key');
    if (!response.ok || !Array.isArray(body?.data) || body.data.some(model =>
      typeof model?.id !== 'string' || !model.id || model.id.length > 256)) {
      throw new SiteError('invalid_response', 'AjaxWS 模型目录读取失败');
    }
    return body.data.filter(model => !/^(gpt-image|dall-e|sora)(?:-|$)/.test(model.id));
  }

  const panelToken = auth => auth?.panelToken ?? auth?.metadata?.accessToken;
  const modelKey = auth => auth?.key;
  const accountKey = auth => auth?.metadata?.externalId ? `panel:${auth.metadata.externalId}` : `model:${modelKey(auth)}`;
  const stopped = auth => auth?.metadata?.ajaxwsCyberStopped === true || stoppedAccounts.has(accountKey(auth));
  const statusState = (token, signal) => callJson(`${CHECKIN_PATH}?month=${dayKey().slice(0, 7)}`, { token, signal }).then(checkinState);
  const errorResult = error => ({
    outcome: error.code === 'captcha' ? 'captcha' : error.code === 'inactive' ? 'inactive'
      : error.code === 'already_done' ? 'done' : 'failed',
    message: error instanceof SiteError ? error.message : 'AjaxWS 请求未确认，已停止',
    ...(error.code === 'cyber_policy' ? { err_type: 'cyber_policy' } : {}),
  });

  async function completeModelAuth(auth, signal) {
    if (modelKey(auth) || !panelToken(auth)) return auth;
    let key;
    let error = NO_MODEL_KEY;
    try { key = await discoverModelKey(panelToken(auth), signal); }
    catch (cause) {
      if (cause.code === 'cyber_policy' || cause.code === 'cancelled' || signal?.aborted) throw cause;
      // 模型 Key 是面板会话的补充；发现失败不能丢掉已轮换的登录 Cookie。
      error = `AjaxWS 模型 API Key 读取失败：${cause instanceof SiteError ? cause.message : '请求未确认，已停止'}`;
    }
    return { ...auth, ...(key ? { key, access: key } : {}),
      metadata: { ...auth.metadata, checkinOnly: !key, ajaxwsModelError: key ? undefined : error } };
  }

  async function withAccountLock(auth, work) {
    if (typeof input.client?.auth?.lock !== 'function') {
      throw new SiteError('state_failed', '当前 Magpie 无法锁定 AjaxWS 账号，操作已停止，请更新 Magpie');
    }
    let called = false;
    const result = await input.client.auth.lock({ path: { id: 'ajaxws' } }, current => {
      called = true;
      if (!current || accountKey(current) !== accountKey(auth)) {
        throw new SiteError('needs_login', 'AjaxWS 账号已变更，请重新加载供应商');
      }
      return work(current);
    });
    if (!called) throw new SiteError('state_failed', '当前 Magpie 无法锁定 AjaxWS 账号，操作已停止，请更新 Magpie');
    return result;
  }

  async function saveAuth(auth, update) {
    if (typeof input.client?.auth?.set !== 'function') throw new SiteError('state_failed', 'AjaxWS 账号状态无法保存，操作已停止');
    const next = { ...auth, ...update, metadata: { ...auth.metadata, ...update.metadata } };
    await input.client.auth.set({ path: { id: 'ajaxws' }, body: next });
    Object.assign(auth, next);
  }

  async function saveMetadata(auth, metadata) {
    await saveAuth(auth, { metadata });
  }

  async function resolveModelKey(auth, signal) {
    if (modelKey(auth) || !panelToken(auth)) return modelKey(auth);
    return withAccountLock(auth, async current => {
      if (stopped(current)) throw new SiteError('cyber_policy', CYBER_MESSAGE);
      if (!modelKey(current)) await saveAuth(current, await completeModelAuth(current, signal));
      Object.assign(auth, current);
      return modelKey(current);
    });
  }

  async function rememberStop(auth, locked = false) {
    stoppedAccounts.add(accountKey(auth));
    try {
      const save = current => saveMetadata(current, { ajaxwsCyberStopped: true });
      if (locked) await save(auth);
      else await withAccountLock(auth, save);
      return new SiteError('cyber_policy', CYBER_MESSAGE);
    } catch {
      return new SiteError('cyber_policy', `${CYBER_MESSAGE} 停止状态未能保存，请关闭该账号以避免重启后自动继续。`);
    }
  }

  async function rememberAttempt(auth, day, result) {
    const attempt = { day, result };
    try { await saveMetadata(auth, { ajaxwsCheckin: attempt }); }
    catch { throw new SiteError('state_failed', 'AjaxWS 签到状态无法保存，未提交签到'); }
    attempts.set(auth.metadata.externalId, attempt);
  }

  function previousAttempt(auth) {
    const local = attempts.get(auth.metadata.externalId);
    const saved = auth.metadata.ajaxwsCheckin;
    if (!local || saved?.day > local.day) return saved;
    return local;
  }

  async function authorize(values, signal) {
    const token = tokenInput(values?.accessToken, 'AjaxWS 面板访问令牌');
    const key = String(values?.apiKey ?? '').trim() ? tokenInput(values.apiKey, 'AjaxWS 模型 API Key') : undefined;
    const identity = accountIdentity(await callJson('/api/user/self', { token, signal }));
    // 用户重新登录是显式恢复操作，不沿用先前 cyber 停止状态。
    attempts.delete(identity.externalId);
    stoppedAccounts.delete(`panel:${identity.externalId}`);
    return completeModelAuth({
      // 宿主的 API 保存分支只保留 key/metadata；使用 OAuth 保存分支保留 panelToken。
      type: 'success', access: key ?? token, refresh: '', expires: 0,
      ...(key ? { key } : {}), panelToken: token, accountId: identity.externalId,
      metadata: { externalId: identity.externalId, identityLabel: identity.label, checkinOnly: !key },
    }, signal);
  }

  async function refreshSession(auth, signal) {
    const cookie = tokenInput(auth.refresh, 'AjaxWS 登录会话');
    if (/[;,"\\]/.test(cookie)) throw new SiteError('invalid_token', 'AjaxWS 登录会话格式异常，请重新登录');
    let response;
    try {
      response = await fetchImpl(`${site.panel}/api/user/auth/refresh`, {
        method: 'POST', redirect: 'error',
        headers: { accept: 'application/json', origin: new URL(site.panel).origin,
          cookie: `new_api_refresh=${cookie}`,
          ...(auth.metadata?.ajaxwsSessionId ? { 'x-auth-session': auth.metadata.ajaxwsSessionId } : {}) },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
      });
    } catch {
      throw new SiteError(signal?.aborted ? 'cancelled' : 'request_failed', signal?.aborted ? '操作已取消' : 'AjaxWS 会话续期未确认，已停止，请重新登录');
    }
    let body;
    try { body = await response.json(); } catch {}
    if (cyberPolicy(body)) throw new SiteError('cyber_policy', CYBER_MESSAGE);
    if (response.status === 401 || response.status === 409) {
      throw Object.assign(new SiteError('needs_login', 'AjaxWS 会话已失效或发生变更，请重新登录'), { signIn: 'expired' });
    }
    if (!response.ok || body?.success !== true) throw new SiteError('request_failed', 'AjaxWS 会话续期失败，已停止');
    const data = body.data;
    const identity = accountIdentity(data?.user);
    const expires = numeric(data?.access_expires_at) * 1000;
    const session = data?.session;
    const sessionExpires = numeric(session?.expires_at) * 1000;
    if (data?.token_type !== 'Bearer' || !Number.isFinite(expires) || expires <= Date.now() ||
      typeof session?.sid !== 'string' || !session.sid || session.current !== true ||
      !Number.isFinite(sessionExpires) || sessionExpires <= Date.now()) {
      throw new SiteError('invalid_response', 'AjaxWS 登录会话格式异常，请重新登录');
    }
    if (auth.metadata?.externalId && identity.externalId !== auth.metadata.externalId) {
      throw new SiteError('needs_login', 'AjaxWS 返回了另一个账号，请重新登录');
    }
    if (auth.metadata?.ajaxwsSessionId && session.sid !== auth.metadata.ajaxwsSessionId) {
      throw new SiteError('needs_login', 'AjaxWS 返回了另一个登录会话，请重新登录');
    }
    const cookies = response.headers.getSetCookie();
    const rotated = cookies.map(value => /^new_api_refresh=([^;]*)/.exec(value.trim())?.[1]).find(Boolean);
    if (!rotated) throw new SiteError('invalid_response', 'AjaxWS 未返回更新后的登录会话，请重新登录');
    const token = tokenInput(data.access_token, 'AjaxWS 网页会话');
    return completeModelAuth({ access: modelKey(auth) ?? token, panelToken: token, refresh: tokenInput(rotated, 'AjaxWS 登录会话'), expires,
      ...(modelKey(auth) ? { key: modelKey(auth) } : {}), accountId: identity.externalId,
      metadata: { ...auth.metadata, externalId: identity.externalId, identityLabel: identity.label,
        ajaxwsSessionId: session.sid, checkinOnly: !modelKey(auth) } }, signal);
  }

  async function browserAuthorize(values, { signal } = {}) {
    const key = String(values?.apiKey ?? '').trim() ? tokenInput(values.apiKey, 'AjaxWS 模型 API Key') : undefined;
    if (signal?.aborted) throw new SiteError('cancelled', '操作已取消');
    const browser = await openBrowser(`${site.panel}/profile`, { targetPrefix: `${site.panel}/` });
    let closing;
    const close = () => closing ??= Promise.resolve().then(() => browser.close());
    const abort = () => { void close().catch(() => {}); };
    const isActive = () => typeof browser.isActive === 'function' ? browser.isActive() : true;
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) {
      signal.removeEventListener('abort', abort);
      await close();
      throw new SiteError('cancelled', '操作已取消');
    }
    const readCookie = async () => {
      const result = await browser.command('Network.getCookies', { urls: [`${site.panel}/api/user/auth/refresh`] });
      const host = new URL(site.panel).hostname;
      return result?.cookies?.find(cookie => {
        const domain = String(cookie.domain ?? '').replace(/^\./, '');
        return cookie.name === 'new_api_refresh' && cookie.httpOnly === true && cookie.path === '/api/user/auth' &&
          (host === domain || host.endsWith(`.${domain}`)) && cookie.value;
      })?.value;
    };
    return { url: '', method: 'auto', opened: true,
      instructions: '在刚打开的 AjaxWS 浏览器窗口完成 GitHub 或账号登录。插件将保存会话并读取已有模型 API Key，用于模型、余额与每日签到；验证码需人工完成。',
      async callback(_code, options = {}) {
        const currentSignal = options.signal && signal ? AbortSignal.any([options.signal, signal]) : options.signal ?? signal;
        currentSignal?.addEventListener('abort', abort, { once: true });
        try {
          const deadline = Date.now() + 5 * 60 * 1000;
          let cookie;
          while (Date.now() < deadline && isActive()) {
            if (currentSignal?.aborted) throw new SiteError('cancelled', '操作已取消');
            if (await readCookie()) {
              await browser.command('Page.setWebLifecycleState', { state: 'frozen' });
              cookie = await readCookie();
              break;
            }
            await delay(500, undefined, currentSignal ? { signal: currentSignal } : undefined);
          }
          if (currentSignal?.aborted) throw new SiteError('cancelled', '操作已取消');
          if (!cookie) throw new SiteError('needs_login', 'AjaxWS 登录未完成，请重新发起浏览器登录');
          await close();
          const session = await refreshSession({ refresh: cookie, ...(key ? { key } : {}) }, currentSignal);
          attempts.delete(session.metadata.externalId);
          stoppedAccounts.delete(`panel:${session.metadata.externalId}`);
          return { type: 'success', ...session };
        } catch (error) {
          return { type: 'failed', error: currentSignal?.aborted ? '操作已取消'
            : error instanceof SiteError ? error.message : 'AjaxWS 浏览器会话读取失败，请重新登录',
            ...(error.code === 'cyber_policy' ? { err_type: 'cyber_policy' } : {}) };
        } finally {
          signal?.removeEventListener('abort', abort);
          currentSignal?.removeEventListener('abort', abort);
          await close();
        }
      },
    };
  }

  async function readUsage(auth, signal, locked = false) {
    const token = panelToken(auth);
    if (stopped(auth)) return { error: CYBER_MESSAGE, err_type: 'cyber_policy', windows: [] };
    if (!token) return { plan: 'AjaxWS API Key', windows: [
      { name: '账户余额', display: '使用 AjaxWS 浏览器登录以读取余额和每日签到', aside: true },
    ] };
    try {
      const profile = await callJson('/api/user/self', { token, signal });
      const identity = verifyIdentity(profile, auth);
      const status = await callJson('/api/status', { signal });
      const display = quotaDisplay(status);
      const balance = display.convert(profile.quota);
      const windows = [{ name: '账户余额', balance, unit: display.unit }];
      const used = numeric(profile.used_quota);
      if (Number.isFinite(used)) windows.push({ name: '累计消耗', display: display.format(display.convert(used)), aside: true });
      let checkin = status.checkin_enabled === false ? '站点当前未开启签到' : '无法确认站点签到开关';
      if (status.checkin_enabled === true) {
        try {
          const state = await statusState(token, signal);
          checkin = !state.enabled ? '站点当前未开启签到' : state.done ? '今天已签到'
            : status.captcha_enabled || status.turnstile_check ? '需要人工验证，请在网站签到' : '今日可签到';
        } catch (error) {
          if (error.code === 'cyber_policy') throw error;
          checkin = errorResult(error).message;
        }
      }
      windows.push({ name: '每日签到', display: checkin, aside: true });
      if (!modelKey(auth) && auth.metadata?.ajaxwsModelError) {
        windows.push({ name: '模型目录', display: auth.metadata.ajaxwsModelError, aside: true });
      }
      return { user: identity.label, plan: 'AjaxWS', balance: display.format(balance), windows };
    } catch (error) {
      if (error.code === 'cyber_policy') error = await rememberStop(auth, locked);
      return { error: error instanceof SiteError ? error.message : 'AjaxWS 余额读取失败', windows: [],
        ...(error.code === 'cyber_policy' ? { err_type: 'cyber_policy' } : {}) };
    }
  }

  async function usage(getAuth, _provider, { signal } = {}) {
    try {
      const auth = await getAuth();
      return typeof input.client?.auth?.lock === 'function'
        ? await withAccountLock(auth, current => readUsage(current, signal, true))
        : await readUsage(auth, signal);
    } catch (error) {
      return { error: error instanceof SiteError ? error.message : 'AjaxWS 余额读取失败', windows: [],
        ...(error.code === 'cyber_policy' ? { err_type: 'cyber_policy' } : {}) };
    }
  }

  async function performCheckin(auth, signal) {
    const token = panelToken(auth);
    const expected = auth.metadata.externalId;
    const day = dayKey();
    const previous = previousAttempt(auth);
    // cyber_policy 等待用户更新账号；每日调度不能用下一次 GET 自动恢复它。
    if (stopped(auth)) return errorResult(new SiteError('cyber_policy', CYBER_MESSAGE));
    try {
      verifyIdentity(await callJson('/api/user/self', { token, signal }), auth);
      const status = await callJson('/api/status', { signal });
      if (status.checkin_enabled === false) return { outcome: 'inactive', message: '站点当前未开启签到' };
      if (status.checkin_enabled !== true) throw new SiteError('invalid_response', 'AjaxWS 未返回签到开关，未提交签到');
      const state = await statusState(token, signal);
      if (!state.enabled) return { outcome: 'inactive', message: '站点当前未开启签到' };
      if (state.done) return { outcome: 'done', message: '今天已签到' };
      if (previous?.day === day) return previous.result;
      if (status.captcha_enabled || status.turnstile_check) {
        return { outcome: 'captcha', message: 'AjaxWS 要求人工验证，请在网站完成签到' };
      }
      // 在提交前确认奖励换算可用。未知结果只允许 GET 确认，当日不重发 POST。
      const display = quotaDisplay(status);
      const unknown = { outcome: 'failed', message: 'AjaxWS 签到已提交，结果尚未确认；当天不再自动提交，请核对网站记录' };
      // 宿主账号锁内先保存去重标记，重启后仍只读确认，不重发当天的领取。
      await rememberAttempt(auth, day, unknown);
      try {
        const claimed = await callJson(CHECKIN_PATH, { token, method: 'POST', signal });
        const quota = numeric(claimed.quota_awarded);
        if (!Number.isFinite(quota) || quota < 0 || !/^\d{4}-\d{2}-\d{2}$/.test(claimed.checkin_date ?? '')) {
          throw new SiteError('invalid_response', 'AjaxWS 未返回有效签到结果');
        }
        const credit = display.convert(quota);
        const result = { outcome: 'claimed', credit, message: `签到成功，获得 ${display.format(credit)}` };
        attempts.set(expected, { day, result });
        return result;
      } catch (error) {
        if (['cyber_policy', 'captcha', 'needs_login', 'needs_attention', 'already_done', 'inactive'].includes(error.code)) {
          if (error.code === 'cyber_policy') error = await rememberStop(auth, true);
          const result = errorResult(error);
          attempts.set(expected, { day, result });
          return result;
        }
        if (!signal?.aborted) {
          try {
            if ((await statusState(token, signal)).done) {
              const result = { outcome: 'done', message: '已确认今天已签到，请在网站核对奖励金额' };
              attempts.set(expected, { day, result });
              return result;
            }
          } catch (confirmationError) {
            if (confirmationError.code === 'cyber_policy') {
              return errorResult(await rememberStop(auth, true));
            }
          }
        }
        return unknown;
      }
    } catch (error) {
      if (error.code === 'cyber_policy') error = await rememberStop(auth, true);
      return errorResult(error);
    }
  }

  async function checkin(getAuth, _provider, { signal } = {}) {
    const auth = await getAuth();
    if (!panelToken(auth)) return { outcome: 'ineligible', message: '请先使用 AjaxWS 浏览器登录，模型 API Key 不能用于签到' };
    const id = auth.metadata?.externalId;
    if (!id) return { outcome: 'ineligible', message: '缺少 AjaxWS 账号身份，请重新发起浏览器登录' };
    if (activeCheckins.has(id)) return activeCheckins.get(id);
    const run = async current => {
      const latest = current ?? await getAuth();
      if (latest?.metadata?.externalId !== id || !panelToken(latest)) {
        return { outcome: 'ineligible', message: 'AjaxWS 账号已变更，请重新加载供应商' };
      }
      return performCheckin(latest, signal);
    };
    const pending = Promise.resolve().then(() => withAccountLock(auth, run))
      .catch(error => errorResult(error))
      .finally(() => activeCheckins.delete(id));
    activeCheckins.set(id, pending);
    return pending;
  }

  return {
    async config(config) {
      config.provider ??= {};
      config.provider.ajaxws = { ...config.provider.ajaxws, name: 'AjaxWS', npm: '@ai-sdk/openai', api: site.baseUrl, models: {} };
    },
    auth: {
      provider: 'ajaxws', usage, checkin,
      methods: [
        {
          id: 'browser', type: 'oauth', label: 'AjaxWS 浏览器登录（余额与每日签到）',
          prompts: [{ type: 'password', key: 'apiKey', message: '模型 API Key（可选；留空自动读取账号已有 Key）' }],
          async authorize(values, options) {
            try { return await browserAuthorize(values, options); }
            catch (error) { return { type: 'failed', error: error instanceof SiteError ? error.message
              : '无法打开 Chrome/Edge，请安装浏览器或设置 XINGCHI_BROWSER' }; }
          },
        },
        {
          id: 'session', type: 'api', label: 'AjaxWS 已有面板令牌（兼容方式）',
          prompts: [
            { type: 'password', key: 'accessToken', message: '已有面板访问令牌；没有令牌请改用浏览器登录' },
            { type: 'password', key: 'apiKey', message: '模型 API Key（可选；留空自动读取账号已有 Key）' },
          ],
          async authorize(values, { signal } = {}) {
            try { return await authorize(values, signal); }
            catch (error) { return { type: 'failed', error: error.message,
              ...(error.code === 'cyber_policy' ? { err_type: 'cyber_policy' } : {}) }; }
          },
        },
        {
          id: 'key', type: 'api', label: 'AjaxWS 模型 API Key',
          prompts: [{ type: 'password', key: 'apiKey', message: 'AjaxWS 模型 API Key' }],
          async authorize(values) {
            try {
              const key = tokenInput(values?.apiKey, 'AjaxWS 模型 API Key');
              stoppedAccounts.delete(`model:${key}`);
              return { type: 'success', key };
            }
            catch (error) { return { type: 'failed', error: error.message }; }
          },
        },
      ],
      refreshLead: 60000,
      async refresh(auth) {
        if (stopped(auth)) throw Object.assign(new SiteError('cyber_policy', CYBER_MESSAGE), { signIn: 'expired' });
        if (!auth?.refresh || !auth.metadata?.ajaxwsSessionId || !auth.metadata?.externalId) return {};
        try { return await refreshSession(auth); }
        catch (error) {
          if (error.code === 'cyber_policy') throw Object.assign(await rememberStop(auth, true), { signIn: 'expired' });
          // 刷新会轮换 Cookie；结果未确认时禁止宿主用旧 Cookie 再次续期。
          throw Object.assign(error, { signIn: 'expired' });
        }
      },
      async loader(getAuth) {
        const initial = await getAuth();
        if (!stopped(initial)) {
          try { await resolveModelKey(initial); }
          catch (error) {
            if (error.code === 'cyber_policy') throw await rememberStop(initial);
            throw error;
          }
        }
        return {
          baseURL: site.baseUrl, apiKey: modelKey(initial) ?? '',
          async fetch(target, init = {}) {
            const auth = await getAuth();
            if (stopped(auth)) return stoppedResponse();
            const url = new URL(target instanceof Request ? target.url : target, `${site.baseUrl}/`);
            const base = new URL(`${site.baseUrl}/`);
            if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) {
              throw new SiteError('invalid_target', '模型 API Key 只能发送到 AjaxWS 配置的同源模型接口');
            }
            const key = modelKey(auth);
            if (!key) throw new SiteError('needs_key', auth?.metadata?.ajaxwsModelError ?? NO_MODEL_KEY);
            const request = new Request(target instanceof Request ? target : url, init);
            const headers = new Headers(request.headers);
            for (const name of ['authorization', 'x-api-key', 'x-goog-api-key', 'cookie']) headers.delete(name);
            headers.set('authorization', `Bearer ${key}`);
            const response = await fetchImpl(new Request(request, { headers, redirect: 'manual' }));
            if ((response.headers.get('content-type') ?? '').includes('json')) {
              let error;
              try { error = await response.clone().json(); } catch {}
              if (cyberPolicy(error)) return stoppedResponse((await rememberStop(auth)).message);
            }
            return response;
          },
        };
      },
    },
    provider: {
      id: 'ajaxws',
      async models(_provider, { auth, signal } = {}) {
        if (stopped(auth)) throw new SiteError('cyber_policy', CYBER_MESSAGE);
        if (!modelKey(auth) && !panelToken(auth)) return {};
        try {
          const key = await resolveModelKey(auth, signal);
          if (!key) throw new SiteError('needs_key', auth.metadata?.ajaxwsModelError ?? NO_MODEL_KEY);
          return Object.fromEntries((await readModels(key, signal)).map(model => [model.id, modelEntry(model, site.baseUrl)]));
        } catch (error) {
          if (error.code === 'cyber_policy') throw await rememberStop(auth);
          throw error;
        }
      },
    },
  };
}
