const ORIGIN = 'https://ai.ajaxws.xyz';
const CHECKIN_PATH = '/api/user/checkin';
const CYBER_MESSAGE = 'cyber_policy: 请求已终止，等待用户明确指示。';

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
    throw new SiteError('needs_login', 'AjaxWS 返回了另一个账号，请重新添加正确的面板访问令牌');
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
  const modelEntry = dependencies.modelEntry;
  const activeCheckins = new Map();
  const attempts = new Map();
  const stoppedAccounts = new Set();

  async function callJson(path, { token, method = 'GET', signal } = {}) {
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
    if (response.status === 401) throw new SiteError('needs_login', 'AjaxWS 面板访问令牌已失效，请更新令牌');
    const message = typeof body?.message === 'string' ? body.message : '';
    if (/captcha|turnstile|验证码|人机验证/i.test(message)) {
      throw new SiteError('captcha', 'AjaxWS 要求人工验证，请在网站完成签到');
    }
    if (response.status === 403) throw new SiteError('needs_attention', 'AjaxWS 拒绝访问，请检查令牌权限或在网站处理验证');
    if (!response.ok || body?.success !== true) {
      if (/already checked in today|今日已签到|今天已签到/i.test(message)) throw new SiteError('already_done', '今天已签到');
      if (/check-in feature is not enabled|签到功能未启用/i.test(message)) throw new SiteError('inactive', '站点当前未开启签到');
      throw new SiteError('request_failed', 'AjaxWS 请求失败，已停止');
    }
    if (!record(body.data)) throw new SiteError('invalid_response', 'AjaxWS 响应格式异常');
    return body.data;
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

  async function saveMetadata(auth, metadata) {
    if (typeof input.client?.auth?.set !== 'function') throw new SiteError('state_failed', 'AjaxWS 账号状态无法保存，操作已停止');
    await input.client.auth.set({ path: { id: 'ajaxws' }, body: {
      ...auth, metadata: { ...auth.metadata, ...metadata },
    } });
    auth.metadata = { ...auth.metadata, ...metadata };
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
    // 用户重新添加面板令牌是显式恢复操作，不沿用先前 cyber 停止状态。
    attempts.delete(identity.externalId);
    stoppedAccounts.delete(`panel:${identity.externalId}`);
    return {
      // 宿主的 API 保存分支只保留 key/metadata；使用 OAuth 保存分支保留 panelToken。
      type: 'success', access: key ?? token, refresh: '', expires: 0,
      ...(key ? { key } : {}), panelToken: token, accountId: identity.externalId,
      metadata: { externalId: identity.externalId, identityLabel: identity.label, checkinOnly: !key },
    };
  }

  async function readUsage(auth, signal, locked = false) {
    const token = panelToken(auth);
    if (stopped(auth)) return { error: CYBER_MESSAGE, err_type: 'cyber_policy', windows: [] };
    if (!token) return { plan: 'AjaxWS API Key', windows: [
      { name: '账户余额', display: '添加面板访问令牌以读取余额和每日签到', aside: true },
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
    if (!panelToken(auth)) return { outcome: 'ineligible', message: '自动签到需要 AjaxWS 面板访问令牌，模型 API Key 不能用于签到' };
    const id = auth.metadata?.externalId;
    if (!id) return { outcome: 'ineligible', message: '缺少 AjaxWS 账号身份，请重新添加面板访问令牌' };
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
          id: 'session', type: 'api', label: 'AjaxWS 面板访问令牌（余额与自动签到）',
          prompts: [
            { type: 'password', key: 'accessToken', message: '安全设置中的访问令牌（profile:read、wallet:read、wallet:write）' },
            { type: 'password', key: 'apiKey', message: '模型 API Key（可选，同一账号需要调用模型时填写）' },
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
      async refresh() { return {}; },
      async loader(getAuth) {
        const initial = await getAuth();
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
            if (!key) throw new SiteError('needs_login', 'AjaxWS 模型 API Key 已移除，请重新添加');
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
        if (!modelKey(auth)) return {};
        if (stopped(auth)) throw new SiteError('cyber_policy', CYBER_MESSAGE);
        try {
          return Object.fromEntries((await readModels(modelKey(auth), signal)).map(model => [model.id, modelEntry(model, site.baseUrl)]));
        } catch (error) {
          if (error.code === 'cyber_policy') throw await rememberStop(auth);
          throw error;
        }
      },
    },
  };
}
