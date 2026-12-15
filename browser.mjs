// 浏览器登录：起一个带调试端口的 Chrome/Edge，用 CDP 读页面里的会话令牌。
//
// 为什么不用邮箱密码直接登录：星驰面板的登录被 Cloudflare Turnstile 强制守着，
// 程序化提交会被拒（POST /api/v1/auth/login 返回
// "turnstile verification failed"）。真人用自己的浏览器点一下就绕开了。
//
// 做法与社区插件（opencode-agnes-auth 等）一致：
//   1. 每次用全新的临时 user-data-dir 起一个浏览器窗口，打开登录页；
//   2. 用户在窗口里正常登录；
//   3. 插件轮询页面里的 localStorage，拿到 auth_token / refresh_token；
//   4. 关掉浏览器，把令牌交给 magpie。
//
// 不复用旧 profile，避免添加账号时直接接收上次的令牌；关闭时清理本次目录。

import { spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync } from "node:fs"
import { rm } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { freeggAccessExpiresAt } from "./freegg-session.mjs"

const activeBrowsers = new Set()
process.once("exit", () => {
  for (const child of activeBrowsers) {
    try {
      child.kill("SIGKILL")
    } catch {}
  }
})

export function browserArgs(profile, port, url) {
  return [
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-background-mode",
    "--new-window",
    url,
  ]
}

export function browserProfileDir(env = process.env, platform = process.platform) {
  if (env.XINGCHI_PROFILE) return env.XINGCHI_PROFILE
  if (platform === "win32") {
    return join(env.LOCALAPPDATA || env.APPDATA || tmpdir(), "magpie", "xingchi-browser")
  }
  return join(
    env.XDG_CONFIG_HOME || join(env.HOME || tmpdir(), ".config"),
    "magpie",
    "xingchi-browser",
  )
}

export function findBrowser(platform = process.platform, env = process.env) {
  if (env.XINGCHI_BROWSER && existsSync(env.XINGCHI_BROWSER)) return env.XINGCHI_BROWSER
  const home = env.HOME || ""
  const candidates =
    platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
          join(home, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
        ]
      : platform === "win32"
        ? [
            join(env.PROGRAMFILES || "", "Google/Chrome/Application/chrome.exe"),
            join(env["PROGRAMFILES(X86)"] || "", "Google/Chrome/Application/chrome.exe"),
            join(env.LOCALAPPDATA || "", "Google/Chrome/Application/chrome.exe"),
            join(env.PROGRAMFILES || "", "Microsoft/Edge/Application/msedge.exe"),
            join(env["PROGRAMFILES(X86)"] || "", "Microsoft/Edge/Application/msedge.exe"),
          ]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/snap/bin/chromium",
            "/usr/bin/microsoft-edge",
          ]
  return candidates.find((path) => path && existsSync(path)) ?? ""
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

export async function cdpTarget(port, targetPrefix) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(1200),
    })
    if (!res.ok) return null
    const list = await res.json()
    return (
      list.find(
        (target) =>
          target?.type === "page" &&
          typeof target.url === "string" &&
          target.url.startsWith(targetPrefix) &&
          target.webSocketDebuggerUrl,
      ) ?? null
    )
  } catch {
    return null
  }
}

export function cdpEvaluate(
  webSocketUrl,
  expression,
  timeout = 3000,
  WebSocketImpl = globalThis.WebSocket,
) {
  return new Promise((resolve, reject) => {
    let ws
    try {
      ws = new WebSocketImpl(webSocketUrl)
    } catch (error) {
      reject(error)
      return
    }
    const timer = setTimeout(() => {
      try {
        ws.close()
      } catch {}
      reject(new Error("CDP timed out"))
    }, timeout)
    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          id: 1,
          method: "Runtime.evaluate",
          params: { expression, returnByValue: true },
        }),
      )
    }
    ws.onerror = () => {
      clearTimeout(timer)
      reject(new Error("CDP connection failed"))
    }
    ws.onmessage = (event) => {
      let message
      try {
        message = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (message.id !== 1) return
      clearTimeout(timer)
      try {
        ws.close()
      } catch {}
      if (message.error) {
        reject(new Error(message.error.message || "CDP evaluation failed"))
        return
      }
      if (message.result?.exceptionDetails) {
        const details = message.result.exceptionDetails
        const text =
          details.exception?.description ||
          details.exception?.value ||
          details.text ||
          "CDP evaluation failed"
        reject(Object.assign(new Error(String(text)), { fatal: true }))
        return
      }
      resolve(message.result?.result?.value)
    }
  })
}

// 通用 CDP 命令：openBrowserSession 的登录流程需要在同一页面连接上
// 先触发 auth/refresh，再用 Network.getCookies 取轮换后的 cookie。
export function cdpCommand(
  webSocketUrl,
  method,
  params = {},
  timeout = 5000,
  WebSocketImpl = globalThis.WebSocket,
) {
  return new Promise((resolve, reject) => {
    let ws
    try {
      ws = new WebSocketImpl(webSocketUrl)
    } catch (error) {
      reject(error)
      return
    }
    const timer = setTimeout(() => {
      try {
        ws.close()
      } catch {}
      reject(new Error("CDP timed out"))
    }, timeout)
    ws.onopen = () => {
      ws.send(JSON.stringify({ id: 1, method, params }))
    }
    ws.onerror = () => {
      clearTimeout(timer)
      reject(new Error("CDP connection failed"))
    }
    ws.onmessage = (event) => {
      let message
      try {
        message = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (message.id !== 1) return
      clearTimeout(timer)
      try {
        ws.close()
      } catch {}
      if (message.error) {
        reject(new Error(message.error.message || "CDP command failed"))
        return
      }
      resolve(message.result)
    }
  })
}

const JARVIS_AUTH_PATHS = new Set([
  "/api/v1/auth/login",
  "/api/v1/auth/login/2fa",
  "/api/v1/auth/refresh",
])

function parseJarvisAuthBundle(body) {
  let payload
  try {
    payload = JSON.parse(body)
  } catch {
    return null
  }
  if (Object.hasOwn(payload ?? {}, "code") && payload.code !== 0) return null
  const data = payload?.code === 0 && payload?.data && typeof payload.data === "object"
    ? payload.data
    : payload?.data && typeof payload.data === "object" ? payload.data : payload
  const accessToken = typeof data?.access_token === "string" ? data.access_token.trim() : ""
  const refreshToken = typeof data?.refresh_token === "string" ? data.refresh_token.trim() : ""
  const expiresIn = Number(data?.expires_in)
  if (!accessToken || !refreshToken || !Number.isFinite(expiresIn) || expiresIn <= 0) return null
  return {
    accessToken,
    refreshToken,
    expiresAt: Date.now() + expiresIn * 1000,
    email: typeof data?.user?.email === "string" ? data.user.email : undefined,
    user: data?.user && typeof data.user === "object" ? data.user : undefined,
  }
}

function parseTwelveZXAuthBundle(body) {
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    return null;
  }
  if (payload?.success !== true || !payload.data || typeof payload.data !== 'object') return null;
  const data = payload.data;
  const accessToken = typeof data.access_token === 'string' ? data.access_token.trim() : '';
  const accessExpiresAt = Number(data.access_expires_at);
  const expiresIn = Number(data.expires_in);
  const expiresAt = accessExpiresAt > 1e12
    ? accessExpiresAt
    : Number.isFinite(accessExpiresAt) && accessExpiresAt > 0
      ? accessExpiresAt * 1000
      : Number.isFinite(expiresIn) && expiresIn > 0
        ? Date.now() + expiresIn * 1000
        : undefined;
  const user = data.user && typeof data.user === 'object' ? data.user : null;
  if (!accessToken || (expiresAt !== undefined && (!Number.isFinite(expiresAt) || expiresAt <= Date.now()))) return null;
  return {
    accessToken,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(user ? { user } : {}),
  };
}

function twelveZXRefreshCookie(headers) {
  const raw = Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === 'set-cookie')?.[1];
  const values = Array.isArray(raw) ? raw : [raw];
  for (const value of values) {
    const match = String(value ?? '').match(/(?:^|[,;\s])new_api_refresh=([^;,\s]+)/);
    if (match?.[1]) return match[1];
  }
  return '';
}

// Observe the normal login response and the site's access_token storage entry.
// Dedicated CDP storage/cookie reads survive the immediate post-login redirect;
// this flow never evaluates page JavaScript or submits login/refresh requests.
export async function captureTwelveZXSession(
  session,
  {
    origin = 'https://api.12zx.net',
    timeoutMs = 5 * 60 * 1000,
    cookieGraceMs = 3000,
    pollMs = 500,
    signal,
    WebSocketImpl = globalThis.WebSocket,
    cdpTargetImpl = cdpTarget,
  } = {},
) {
  signal?.throwIfAborted();
  const port = Number(session?.port);
  if (!Number.isFinite(port) || port <= 0) throw new Error('12ZX 登录会话缺少调试端口');
  const siteOrigin = new URL(origin).origin;
  const deadline = Date.now() + timeoutMs;
  let target = null;
  while (Date.now() < deadline && session?.isActive?.() !== false) {
    signal?.throwIfAborted();
    target = await cdpTargetImpl(port, `${siteOrigin}/`);
    if (target?.webSocketDebuggerUrl) break;
    await new Promise(resolve => setTimeout(resolve, Math.min(500, Math.max(1, deadline - Date.now()))));
  }
  signal?.throwIfAborted();
  if (!target?.webSocketDebuggerUrl) throw new Error('12ZX 登录页未就绪或已关闭');

  return new Promise((resolve, reject) => {
    let ws;
    let settled = false;
    let nextId = 1;
    const enableIds = new Map();
    let enableTimer;
    let pollTimer;
    let cookieGraceTimer;
    let storageAvailable = false;
    let bundle = null;
    let bundleRequestId = '';
    const requests = new Map();
    const extraCookies = new Map();
    const pendingCommands = new Map();
    const inFlight = new Set();
    let cookieLookup = 0;
    let storageLookup = 0;
    const timer = setTimeout(() => {
      if (bundle) finish(null, { ...bundle, refreshToken: '' });
      else finish(new Error('12ZX 未读取到网页登录令牌，登录等待已超时，请重新发起登录'));
    }, Math.max(1, deadline - Date.now()));

    function finish(error, value) {
      if (settled) return;
      if (!error && signal?.aborted) {
        error = signal.reason instanceof Error ? signal.reason : new DOMException('12ZX 登录已取消', 'AbortError');
      }
      settled = true;
      clearTimeout(timer);
      clearTimeout(enableTimer);
      clearTimeout(pollTimer);
      clearTimeout(cookieGraceTimer);
      signal?.removeEventListener('abort', abort);
      try { ws?.close(); } catch {}
      if (error) reject(error);
      else resolve(value);
    }

    function abort() {
      finish(signal.reason instanceof Error ? signal.reason : new DOMException('12ZX 登录已取消', 'AbortError'));
    }

    function requestCookies() {
      if (settled || !bundle || cookieLookup) return;
      cookieLookup = nextId++;
      ws.send(JSON.stringify({
        id: cookieLookup,
        method: 'Network.getCookies',
        params: { urls: [`${siteOrigin}/api/user/auth/refresh`] },
      }));
    }

    function waitForRefreshCookie() {
      if (settled || !bundle || cookieGraceTimer) return;
      cookieGraceTimer = setTimeout(() => {
        if (bundle && !settled) finish(null, { ...bundle, refreshToken: '' });
      }, Math.max(0, cookieGraceMs));
    }

    function poll() {
      if (settled) return;
      if (session?.isActive?.() === false) {
        if (bundle) finish(null, { ...bundle, refreshToken: '' });
        else finish(new Error('12ZX 登录浏览器已关闭，未完成账号确认'));
        return;
      }
      if (bundle) {
        requestCookies();
      } else if (storageAvailable && !storageLookup) {
        storageLookup = nextId++;
        ws.send(JSON.stringify({
          id: storageLookup,
          method: 'DOMStorage.getDOMStorageItems',
          params: { storageId: { securityOrigin: siteOrigin, isLocalStorage: true } },
        }));
      }
      pollTimer = setTimeout(poll, Math.max(10, pollMs));
    }

    try {
      ws = new WebSocketImpl(target.webSocketDebuggerUrl);
    } catch (error) {
      finish(error);
      return;
    }
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) {
      abort();
      return;
    }
    ws.onopen = () => {
      if (settled) return;
      const networkEnableId = nextId++;
      const storageEnableId = nextId++;
      enableIds.set(networkEnableId, 'Network.enable');
      enableIds.set(storageEnableId, 'DOMStorage.enable');
      enableTimer = setTimeout(() => finish(new Error('无法监听 12ZX 网页登录响应')), 5000);
      ws.send(JSON.stringify({ id: networkEnableId, method: 'Network.enable', params: {} }));
      ws.send(JSON.stringify({ id: storageEnableId, method: 'DOMStorage.enable', params: {} }));
    };
    ws.onerror = () => {
      if (bundle) finish(null, { ...bundle, refreshToken: '' });
      else finish(new Error('12ZX 网页登录监听连接失败'));
    };
    ws.onclose = () => {
      if (settled) return;
      if (bundle) finish(null, { ...bundle, refreshToken: '' });
      else finish(new Error('12ZX 登录浏览器已关闭，未捕获到完整登录响应'));
    };
    ws.onmessage = event => {
      if (settled) return;
      let message;
      try { message = JSON.parse(String(event.data)); } catch { return; }

      if (enableIds.has(message.id)) {
        const method = enableIds.get(message.id);
        enableIds.delete(message.id);
        if (message.error && method === 'Network.enable') {
          finish(new Error('无法监听 12ZX 网页登录响应'));
          return;
        }
        if (method === 'DOMStorage.enable' && !message.error) storageAvailable = true;
        if (enableIds.size === 0) {
          clearTimeout(enableTimer);
          poll();
        }
        return;
      }
      if (cookieLookup && message.id === cookieLookup) {
        cookieLookup = 0;
        if (message.error) return;
        const cookie = message.result?.cookies?.find(entry =>
          entry.name === 'new_api_refresh' && typeof entry.value === 'string' && entry.value);
        if (cookie && bundle) finish(null, { ...bundle, refreshToken: cookie.value });
        return;
      }
      if (storageLookup && message.id === storageLookup) {
        storageLookup = 0;
        // An earlier storage read must not replace a newer login's identity or expiry.
        if (bundle) return;
        const accessToken = message.result?.entries?.find(entry =>
          Array.isArray(entry) && entry[0] === 'access_token' && typeof entry[1] === 'string')?.[1]?.trim();
        if (!message.error && accessToken) {
          bundle = { accessToken };
          requestCookies();
          waitForRefreshCookie();
        }
        return;
      }
      if (Number.isInteger(message.id) && pendingCommands.has(message.id)) {
        const requestId = pendingCommands.get(message.id);
        pendingCommands.delete(message.id);
        inFlight.delete(requestId);
        if (message.error || typeof message.result?.body !== 'string') return;
        const body = message.result.base64Encoded
          ? Buffer.from(message.result.body, 'base64').toString('utf8')
          : message.result.body;
        const found = parseTwelveZXAuthBundle(body);
        if (found) {
          bundle = found;
          bundleRequestId = requestId;
          const refreshToken = extraCookies.get(requestId) || requests.get(requestId)?.refreshToken;
          if (refreshToken) finish(null, { ...bundle, refreshToken });
          else {
            requestCookies();
            waitForRefreshCookie();
          }
        }
        return;
      }

      const params = message.params;
      if (message.method === 'Network.responseReceived' && params?.response?.url) {
        try {
          const responseUrl = new URL(params.response.url);
          if (responseUrl.origin !== siteOrigin ||
              !['/api/user/login', '/api/user/login/2fa', '/api/user/passkey/login/finish',
                '/api/user/auth/refresh'].includes(responseUrl.pathname) ||
              params.response.status < 200 || params.response.status >= 400) return;
          const cookie = twelveZXRefreshCookie(params.response.headers);
          requests.set(params.requestId, { path: responseUrl.pathname, refreshToken: cookie });
        } catch {}
        return;
      }
      if (message.method === 'Network.responseReceivedExtraInfo') {
        const cookie = twelveZXRefreshCookie(params?.headers);
        if (cookie && params.requestId) {
          extraCookies.set(params.requestId, cookie);
          if (bundle && params.requestId === bundleRequestId) {
            finish(null, { ...bundle, refreshToken: cookie });
          }
        }
        return;
      }
      if (message.method === 'Network.loadingFinished' && requests.has(params?.requestId) &&
          !inFlight.has(params.requestId)) {
        const id = nextId++;
        inFlight.add(params.requestId);
        pendingCommands.set(id, params.requestId);
        ws.send(JSON.stringify({ id, method: 'Network.getResponseBody', params: { requestId: params.requestId } }));
      } else if (message.method === 'Network.loadingFailed') {
        requests.delete(params?.requestId);
        inFlight.delete(params?.requestId);
      }
    };
  });
}

// JarvisAI login responses already contain access_token, refresh_token and expires_in.
// Capture those responses through CDP's Network domain so Cloudflare and the site
// handle the login normally; this path never evaluates page JavaScript or storage.
export async function captureJarvisAISession(
  session,
  {
    origin = "https://jarvisai.to",
    timeoutMs = 5 * 60 * 1000,
    pollMs = 500,
    WebSocketImpl = globalThis.WebSocket,
    cdpTargetImpl = cdpTarget,
  } = {},
) {
  const port = Number(session?.port)
  if (!Number.isFinite(port) || port <= 0) throw new Error("JarvisAI 登录会话缺少调试端口")
  const siteOrigin = new URL(origin).origin
  const deadline = Date.now() + timeoutMs
  let target = null
  while (Date.now() < deadline && session?.isActive?.() !== false) {
    target = await cdpTargetImpl(port, `${siteOrigin}/`)
    if (target?.webSocketDebuggerUrl) break
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(1, deadline - Date.now()))))
  }
  if (!target?.webSocketDebuggerUrl) {
    throw new Error("JarvisAI 登录页未就绪或已关闭")
  }

  return new Promise((resolve, reject) => {
    let ws
    let settled = false
    let nextId = 1
    let enableId = 0
    let enableTimer
    const timer = setTimeout(() => finish(new Error("JarvisAI 网页登录超时，请重新发起登录")), Math.max(1, deadline - Date.now()))
    const requests = new Map()
    const inFlight = new Set()
    const pendingCommands = new Map()

    function finish(error, value) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(enableTimer)
      try {
        ws?.close()
      } catch {}
      if (error) reject(error)
      else resolve(value)
    }

    try {
      ws = new WebSocketImpl(target.webSocketDebuggerUrl)
    } catch (error) {
      finish(error)
      return
    }

    ws.onopen = () => {
      enableId = nextId++
      enableTimer = setTimeout(() => finish(new Error("无法监听 JarvisAI 网页登录响应")), 5000)
      ws.send(JSON.stringify({ id: enableId, method: "Network.enable", params: {} }))
    }
    ws.onerror = () => finish(new Error("JarvisAI 网页登录监听连接失败"))
    ws.onclose = () => {
      if (!settled) finish(new Error("JarvisAI 登录浏览器已关闭，未捕获到完整登录响应"))
    }
    ws.onmessage = (event) => {
      let message
      try {
        message = JSON.parse(String(event.data))
      } catch {
        return
      }

      if (message.id === enableId) {
        clearTimeout(enableTimer)
        if (message.error) finish(new Error("无法监听 JarvisAI 网页登录响应"))
        return
      }

      if (Number.isInteger(message.id) && pendingCommands.has(message.id)) {
        const requestId = pendingCommands.get(message.id)
        pendingCommands.delete(message.id)
        inFlight.delete(requestId)
        if (message.error || typeof message.result?.body !== "string") return
        const responseBody = message.result.base64Encoded
          ? Buffer.from(message.result.body, "base64").toString("utf8")
          : message.result.body
        const found = parseJarvisAuthBundle(responseBody)
        if (found) finish(null, found)
        return
      }

      const params = message.params
      if (message.method === "Network.responseReceived" && params?.response?.url) {
        try {
          const responseUrl = new URL(params.response.url)
          if (responseUrl.origin !== siteOrigin || !JARVIS_AUTH_PATHS.has(responseUrl.pathname) ||
              params.response.status < 200 || params.response.status >= 400) return
          requests.set(params.requestId, responseUrl.pathname)
        } catch {}
        return
      }

      if (message.method === "Network.loadingFinished" && requests.has(params?.requestId) &&
          !inFlight.has(params.requestId)) {
        const id = nextId++
        inFlight.add(params.requestId)
        pendingCommands.set(id, params.requestId)
        ws.send(JSON.stringify({
          id,
          method: "Network.getResponseBody",
          params: { requestId: params.requestId },
        }))
      } else if (message.method === "Network.loadingFailed") {
        requests.delete(params?.requestId)
        inFlight.delete(params?.requestId)
      }
    }
  })
}

export function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs)
    child.once("exit", () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

// 登录页正在加载时 Chrome 可能报临时 SecurityError，给它一段宽限时间。
export async function waitForBrowserSession(
  evaluate,
  timeoutMs,
  { isActive = () => true, pollMs = 750, fatalGraceMs = 4000 } = {},
) {
  const deadline = Date.now() + timeoutMs
  let lastFatalText = ""
  let fatalSince = 0
  while (Date.now() < deadline && isActive()) {
    try {
      const value = await evaluate(
        '({access: localStorage.getItem("auth_token"), refresh: localStorage.getItem("refresh_token"), user: localStorage.getItem("auth_user"), expiresAt: localStorage.getItem("token_expires_at")})',
      )
      const access = typeof value?.access === "string" ? value.access.trim() : ""
      if (access) {
        let email
        try {
          email = value?.user ? JSON.parse(String(value.user))?.email : undefined
        } catch {}
        const expiresAt = Number(value?.expiresAt)
        return {
          accessToken: access,
          refreshToken: typeof value?.refresh === "string" ? value.refresh.trim() : "",
          email: typeof email === "string" ? email : undefined,
          expiresAt: Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : 0,
        }
      }
      lastFatalText = ""
      fatalSince = 0
    } catch (error) {
      if (error?.fatal) {
        const text = String(error.message ?? error)
        const now = Date.now()
        if (text !== lastFatalText) {
          lastFatalText = text
          fatalSince = now
        } else if (now - fatalSince >= fatalGraceMs) {
          throw error
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
  if (lastFatalText) throw new Error(lastFatalText)
  return null
}

export async function openBrowserSession(
  url,
  { targetPrefix = "https://xingchiapi.com/", profileDir: profileRoot = browserProfileDir() } = {},
) {
  const browser = findBrowser()
  if (!browser) {
    throw new Error(
      "Chrome or Edge was not found; set XINGCHI_BROWSER or use the token sign-in",
    )
  }
  const port = await freePort()
  mkdirSync(profileRoot, { recursive: true, mode: 0o700 })
  const profileDir = mkdtempSync(join(profileRoot, "login-"))
  try {
    chmodSync(profileDir, 0o700)
  } catch {}

  const child = spawn(browser, browserArgs(profileDir, port, url), {
    stdio: "ignore",
    detached: false,
  })
  activeBrowsers.add(child)

  let closed = false
  let exited = false
  let spawnError = ""
  child.once("error", (error) => {
    spawnError = String(error?.message ?? error)
    exited = true
  })
  child.once("exit", () => {
    exited = true
  })

  let closing = null
  const session = {
    profilePath: profileDir,
    port,
    close,
    isActive() {
      return !closed && !exited
    },
    async evaluate(expression) {
      const target = await cdpTarget(port, targetPrefix)
      if (!target?.webSocketDebuggerUrl) return null
      return await cdpEvaluate(target.webSocketDebuggerUrl, expression)
    },
    async session(timeoutMs) {
      const found = await waitForBrowserSession(
        (expression) => session.evaluate(expression),
        timeoutMs,
        { isActive: () => !closed && !exited },
      )
      if (spawnError) throw new Error(`Chrome failed to start: ${spawnError}`)
      return found
    },
  }

  function close() {
    if (closing) return closing
    closed = true
    closing = (async () => {
      activeBrowsers.delete(child)
      if (child.exitCode === null && child.signalCode === null) {
        // Windows 上 chrome.exe 会带出一串子进程，用 taskkill /T 收干净。
        if (process.platform === "win32" && child.pid) {
          try {
            spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
              stdio: "ignore",
              detached: false,
            })
          } catch {}
        }
        try {
          child.kill("SIGTERM")
        } catch {}
        await waitForExit(child, 2000)
      }
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL")
        } catch {}
        await waitForExit(child, 1000)
      }
      try {
        // Windows 的浏览器子进程可能稍晚释放文件；只删除本次创建的目录。
        await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
      } catch {
        // 清理失败不覆盖登录结果；后续登录仍会创建全新的目录。
      }
    })()
    return closing
  }

  return session
}

// FreeGG (New API fork) 的持久凭据是 HttpOnly cookie `new_api_refresh`：
// 页面内存里的 access token 只活 15 分钟，localStorage 里没有可保存的东西。
// GitHub OAuth 回调不过 Turnstile，所以登录流程是：打开 /sign-in → 用户完成
// GitHub 授权 → 页面内发一次 auth/refresh（满足 Origin 守卫）→ CDP 读 bundle
// 校验登录成功 → Network.getCookies 读轮换后的 refresh cookie。
export async function captureFreeggSession(
  session,
  {
    timeoutMs = 5 * 60 * 1000,
    pollMs = 1500,
    confirmRetryMs = 15_000,
    eventGraceMs = 3_000,
    WebSocketImpl = globalThis.WebSocket,
    cdpTargetImpl = cdpTarget,
  } = {},
) {
  const origin = String(session?.origin ?? "https://freegg.app").replace(/\/+$/, "")
  const port = Number(session?.port)
  if (!Number.isFinite(port) || port <= 0) throw new Error("FreeGG 登录会话缺少调试端口")
  if (!origin) throw new Error("FreeGG 登录会话缺少站点地址")
  const deadline = Date.now() + timeoutMs
  let bundle = null
  let pageTarget = null
  let rotatedFromEvent = null
  let confirmBlocker = null
  let nextConfirmAt = 0
  let networkEnabled = false
  let eventSocketUrl = null
  let eventWs = null

  // Network 事件监听:被动收集 confirm/回调响应里的 Set-Cookie(轮换 Cookie
  // 的 Path=/api/user/auth,按首页 URL 查 Cookie jar 永远查不到;响应事件不受此限)。
  function ensureNetworkListener(target) {
    if (networkEnabled || !target?.webSocketDebuggerUrl) return
    try {
      eventSocketUrl = target.webSocketDebuggerUrl
      eventWs = new WebSocketImpl(eventSocketUrl)
      eventWs.onopen = () => {
        eventWs.send(JSON.stringify({ id: 1, method: "Network.enable", params: {} }))
      }
      eventWs.onmessage = (event) => {
        try {
          const message = JSON.parse(String(event.data))
          const headers = message?.params?.response?.headers ?? message?.params?.headers ?? {}
          const raw = headers["set-cookie"] ?? headers["Set-Cookie"]
          if (typeof raw === "string" && raw.includes("new_api_refresh=")) {
            const match = raw.match(/new_api_refresh=([^;\s]+)/)
            if (match?.[1] && match[1] !== rotatedFromEvent) rotatedFromEvent = match[1]
          }
        } catch {}
      }
      eventWs.onerror = () => {}
      networkEnabled = true
    } catch {}
  }

  async function confirmLogin(target) {
    if (Date.now() < nextConfirmAt) return
    nextConfirmAt = Date.now() + confirmRetryMs
    confirmBlocker = null
    try {
      const result = await cdpCommand(
        target.webSocketDebuggerUrl,
        "Runtime.evaluate",
        {
          expression:
            'fetch("/api/user/auth/refresh",{method:"POST",credentials:"include"}).then(r=>r.json()).catch(e=>({error:String(e&&e.message||e)}))',
          awaitPromise: true,
          returnByValue: true,
        },
        8000,
        WebSocketImpl,
      )
      const value = result?.result?.value
      const data = value?.success === true ? value.data : null
      if (data?.access_token && data?.session?.expires_at) {
        bundle = data
        pageTarget = target
        return
      }
      confirmBlocker = value?.message ?? value?.error ?? "续期未确认"
    } catch (error) {
      confirmBlocker = String(error?.message ?? error)
    }
  }

  while (Date.now() < deadline && !bundle) {
    const target = await cdpTargetImpl(port, `${origin}/`)
    if (target?.webSocketDebuggerUrl) {
      ensureNetworkListener(target)
      // new_api_has_session=1 是 HttpOnly 之外的可见提示 Cookie(实测
      // document.cookie 能看到),出现即代表用户已登录;零请求、不触发限流。
      try {
        const hint = await cdpCommand(
          target.webSocketDebuggerUrl,
          "Runtime.evaluate",
          { expression: 'document.cookie.includes("new_api_has_session")', returnByValue: true },
          5000,
          WebSocketImpl,
        )
        if (hint?.result?.value === true) {
          await confirmLogin(target)
        }
      } catch {
        // 页面跳转中,下一轮再读。
      }
    }
    if (!bundle && confirmBlocker && Date.now() >= deadline - 1500) {
      throw new Error(`FreeGG 登录确认失败:${confirmBlocker}`)
    }
    if (!bundle) await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
  if (!bundle) throw new Error("登录超时了,请重新发起登录")
  if (!pageTarget?.webSocketDebuggerUrl) throw new Error("FreeGG 登录页已关闭,请重新登录")
  // 轮换 Cookie 优先取确认响应事件里的(准确、新鲜),退回 Cookie jar
  // 按 auth 路径查询。
  const graceDeadline = Date.now() + eventGraceMs
  let rotated = null
  while (Date.now() < graceDeadline && !rotated) {
    rotated = rotatedFromEvent
    if (!rotated) {
      try {
        const cookieResult = await cdpCommand(
          pageTarget.webSocketDebuggerUrl,
          "Network.getCookies",
          { urls: [`${origin}/api/user/auth/refresh`] },
          5000,
          WebSocketImpl,
        )
        rotated = (cookieResult?.cookies ?? []).find(
          (entry) => entry.name === "new_api_refresh" && typeof entry.value === "string" && entry.value,
        )?.value
      } catch {}
    }
    if (!rotated) await new Promise((resolve) => setTimeout(resolve, 50))
  }
  if (!rotated) throw new Error("未能读取 FreeGG 会话 Cookie,请重新登录")
  try { eventWs?.close() } catch {}
  return {
    access: bundle.access_token,
    refresh: rotated,
    expires: freeggAccessExpiresAt(bundle),
    user: bundle.user ?? null,
  }
}

// 站点登录页的「GitHub 登录」按钮会先调登出、再申请 OAuth state、最后跳转,
// 任一步失败它只弹「启动 GitHub 登录失败」,插件侧只能盲等超时。插件自己
// 驱动这三步:页面就绪后直接申请 flow_token(新 profile 无旧会话,跳过登出),
// 并把页面导航到与站点构造完全一致的 GitHub 授权地址;失败时抛出站点原始
// 错误,让 Magpie 立即收到原因而不是 5 分钟后才知道超时。
export async function startFreeggGithubOAuth(
  session,
  {
    readyTimeoutMs = 30_000,
    pollMs = 500,
    WebSocketImpl = globalThis.WebSocket,
    cdpTargetImpl = cdpTarget,
  } = {},
) {
  const origin = String(session?.origin ?? "https://freegg.app").replace(/\/+$/, "")
  const port = Number(session?.port)
  if (!Number.isFinite(port) || port <= 0) throw new Error("FreeGG 登录会话缺少调试端口")
  const deadline = Date.now() + readyTimeoutMs
  while (Date.now() < deadline) {
    const ready = await evalOnPage().catch(() => null)
    if (ready === true) break
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }

  const stateResult = await evalOnPage(
    `fetch("/api/oauth/state",{method:"POST",credentials:"include",headers:{"Content-Type":"application/json"},body:JSON.stringify({provider:"github",intent:"login"})}).then(async r => ({status:r.status, body: await r.text()})).catch(e => ({status:0, body:String(e&&e.message||e)}))`,
  )
  let payload = null
  try {
    payload = JSON.parse(stateResult?.body ?? "")
  } catch {}
  const flowToken = payload?.data?.flow_token ?? (typeof payload?.data === "string" ? payload.data : "")
  if (stateResult?.status !== 200 || !flowToken) {
    const reason = payload?.message || stateResult?.body || `HTTP ${stateResult?.status ?? 0}`
    throw new Error(`FreeGG 无法启动 GitHub 登录(${reason})`)
  }

  const clientId = await evalOnPage(
    `fetch("/api/status").then(r=>r.json()).then(j => j.data?.github_client_id ?? "")`,
  )
  if (!clientId) throw new Error("FreeGG 未返回 github_client_id,无法启动 GitHub 登录")

  const authorizeUrl =
    `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(clientId)}` +
    `&state=${encodeURIComponent(flowToken)}&scope=${encodeURIComponent("user:email")}`
  const target = await cdpTargetImpl(port, `${origin}/`)
  if (!target?.webSocketDebuggerUrl) throw new Error("FreeGG 登录页已关闭,无法跳转 GitHub")
  await cdpCommand(
    target.webSocketDebuggerUrl,
    "Page.navigate",
    { url: authorizeUrl },
    5000,
    WebSocketImpl,
  )
  return authorizeUrl

  async function evalOnPage(expression = "document.readyState === 'complete' || document.readyState === 'interactive'", timeout = 10000) {
    const pageTarget = await cdpTargetImpl(port, `${origin}/`)
    if (!pageTarget?.webSocketDebuggerUrl) throw new Error("未找到 FreeGG 登录页")
    const result = await cdpCommand(
      pageTarget.webSocketDebuggerUrl,
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
      timeout,
      WebSocketImpl,
    )
    return result?.result?.value
  }
}
