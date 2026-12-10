# FreeGG GitHub 登录与每日补贴（Daily Allowance）设计

## 背景

FreeGG（New API fork，`v1.0.0-rc.49` 前端 + 更新分支）的站点状态是 `checkin_enabled=false`：标准签到接口存在但站点未开放。该 fork 另有 **Daily Allowance（每日补贴）** 功能，设置文案明确说明：“登录用户每天首次打开站点时自动发放一笔固定额度”。

已核实的机制（全部来自公开前端 bundle 与 New API `v1.0.0-rc.49` 服务端源码，存于 `.superpowers/evidence/`）：

- SPA 的 access token 只在页面内存中，15 分钟过期（`AccessTokenTTL = 15 * time.Minute`）；持久会话是 HttpOnly 的 `new_api_refresh` cookie（`Path=/api/user/auth`，`SameSite=Strict`），`LoginSessionTTL = 30 天`，每次刷新轮换。
- 前端每次冷启动向 `POST /api/user/auth/refresh` 发起续期；成功即进入 dashboard。服务器把这次访问记为会话活跃，Daily Allowance 的“每天首次打开”应在这一刻由服务端入账。
- `refresh` 端点挂 `SessionCookieOriginGuard`：启用安全模式时校验 `Origin`/`Referer` 必须等于站点自身（FreeGG 生产启用 `SESSION_COOKIE_SECURE=true`）。
- refresh 复用旧 token 会话会失败（`AUTH_REFRESH_RACE`/重放窗口），响应 409；必须每次保存最新返回的 cookie。
- 服务端不暴露“补贴已入账”的专用接口；可观察的是 `GET /api/user/self` 的余额与 `GET /api/log/self` 的系统日志。

## 方案

### 登录（一次性，真人）

新增 FreeGG 的 `github` 浏览器登录方法：复用 `openBrowserSession` 起浏览器打开 `https://freegg.app/sign-in`，用户完成 GitHub OAuth 进入 dashboard。插件随后通过 CDP：

1. 轮询页面，确认 SPA 已完成冷启动续期（监听 `Runtime.evaluate` 无法直接读 HttpOnly cookie，因此改为在页面上下文执行一次 `fetch('/api/user/auth/refresh', {method:'POST', credentials:'include'})`，这等价于 SPA 自己发的请求，浏览器自动带 cookie 与 Origin）。
2. 读取 bundle 校验体：`success===true`、`data.access_token`、`data.session.sid/current/expires_at`、`data.user.id/username`。
3. 用 CDP `Network.getCookies`（同一 WS 连接）读取 `https://freegg.app` 的 `new_api_refresh` cookie 值与过期时间。

登录结果保存为宿主 `oauth` 型账号：`refresh = cookie 值`，`expires = session.expires_at`（秒→毫秒），`access` 留空（access token 15 分钟即过期，不作为持久凭据），`metadata.externalId/identityLabel` 取自 bundle 的 user。

### 每日“签到”（等价于打开站点）

FreeGG 的 `auth.checkin` 实现：

1. 若 `auth.type !== 'oauth'` 或无 `refresh` → `ineligible`（提示改用 GitHub 登录方式添加账号）。
2. 在宿主账号锁内读最新账号（沿用 OpenMinds 的 `input.client.auth.lock` 模式），对 `${apiOrigin}/api/user/auth/refresh` 发起 `POST`，带 `Cookie: new_api_refresh=…` 与 `Origin: <origin>`，不跟随重定向。
3. 401/409 → 会话失效，抛 `signIn: 'expired'` 供宿主标记；其他错误按 `failed` 上报，不重试。
4. 成功：从 `Set-Cookie` 解析新的 `new_api_refresh`，并保存到账号（`access` 取 bundle.access_token 以便下一步查询，`refresh` 更新为新 cookie，`expires` 用 bundle.session.expires_at）。
5. 签到判定：续期前先 `GET /api/user/self`（用续期前可用凭据或匿名不可用时直接用续期返回的 access token）取余额 `quotaBefore`；续期成功后再取一次 `quotaAfter`。差额 `> 0` → `outcome: 'claimed'`，`credit = 差额 / quota_per_unit`（USD）；差额为 0 → `outcome: 'done'`（“今日补贴已到账或未开放”，如实描述，不伪造 claimed）。`quota_per_unit` 从 `GET /api/status` 匿名读取。
6. `usage` 钩子不变：仍支持只读令牌账号（`type:'api'` + panelToken）；`checkin` 对该类型返回 `inactive`。

### 续期（Magpie 自动调度）

FreeGG 的 `auth.refresh(auth)`：与 checkin 的续期逻辑共用同一实现（同一函数，同一 cookie 轮换与保存语义），返回 `{ refresh, expires, access }` 字段供宿主合并。宿主按 `expires - refreshLead` 自动续期；access token 15 分钟过期意味着实际续期频率 ≈ 每 10 分钟一次。这恰好保证每天“打开站点”的等价行为由 Magpie 持续维持，且 token 轮换由账号锁串行化，不会重放。

> 说明：宿主默认 `refreshLead` 5 分钟。FreeGG 的 refresh 会话写入 `LastActiveAt` 与 IP/UA，10 分钟一次的刷新频率与真人日常使用一致，不会触发 `AUTH_SESSION_ISSUANCE_LIMIT`（该限制针对“创建新会话”的滚动窗口，续期不创建新会话）。

### 边界

- 不创建/删除任何面板 token，不请求模型生成，不触碰 ChatflowsAI。
- 只读令牌登录方式保留，行为不变；`key` 登录方式保留。
- GitHub OAuth 只在浏览器窗口由真人完成；插件不代填 GitHub 凭据。
- Turnstile 只保护密码登录/注册，OAuth 回调不经过 Turnstile（rc.49 路由表核实）。

## 验收口径

- 离线（loopback fixture）：GitHub 登录方法捕获 cookie 并保存 oauth 账号；checkin 调 refresh、保存轮换 cookie、按余额差上报 claimed/done；会话失效抛 expired；宿主 refresh 钩子复用同一实现。
- 打包：解压包 smoke（9 供应商加载 + FreeGG 新方法存在 + 无网络请求）。
- 实环境（用户手动）：添加 GitHub 登录账号 → Magpie 显示余额；次日 checkin 显示补贴到账金额；连续两日不失败。
