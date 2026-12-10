# FreeGG GitHub 登录与每日补贴实施计划

设计依据：`docs/superpowers/specs/2026-12-10-freegg-github-login-design.md`。所有代码改动基于 TDD：每个任务先写失败测试再实现。

## 文件结构

- `freegg.mjs` — 新增 GitHub 登录方法、refresh/checkin 共用的会话续期与余额差判定。
- `browser.mjs` — 新增 `captureFreeggSession`（页面内 fetch + CDP 读 cookie）。
- `tests/freegg.test.mjs` — 新增 loopback fixture 用例（登录捕获、checkin claimed/done/expired、refresh 轮换）。
- `tests/freegg-browser.test.mjs` — 新增：浏览器捕获路径的 CDP mock 测试。
- `package.json` — 版本 0.13.1。
- `README.md` — FreeGG 段落补充 GitHub 登录与每日补贴说明。

## 任务

### Task 1 — 会话续期核心（RED→GREEN）

1. 在 `tests/freegg.test.mjs` 加 fixture：`POST /api/user/auth/refresh` 校验 `Cookie` 头与 `Origin` 头，返回 bundle + `Set-Cookie: new_api_refresh=<next>; Path=/api/user/auth`，并记录请求。
2. 断言失败用例：`checkin` 对无 refresh 的账号返回 `ineligible`；对 oauth 账号先读余额再调 refresh、保存新 cookie、余额差 > 0 时 `claimed` 且 `credit` 正确；差额 0 时 `done`；401 时抛 `signIn: 'expired'`。
3. 实现 `freegg.mjs`：`refreshSession(fetchImpl, origin, refreshToken, signal)` 返回 `{ bundle, setCookie }`；`touchDailyAllowance` 完成余额差判定；接入 `auth.checkin`。
4. 跑 FreeGG 定向测试至绿。

### Task 2 — auth.refresh 钩子（RED→GREEN）

1. 用例：oauth 账号到期前调 `auth.refresh` 返回 `{ refresh, expires, access }` 并轮换 cookie；api 型账号返回 `{}`。
2. 实现并跑测试。

### Task 3 — GitHub 浏览器登录（RED→GREEN）

1. `tests/freegg-browser.test.mjs`：mock CDP `Runtime.evaluate` 返回 bundle、`Network.getCookies` 返回 `new_api_refresh` cookie；断言 `authorize` 产出 `{type:'success', refresh: <cookie>, expires, metadata.externalId}`。
2. `browser.mjs` 新增 `captureFreeggSession`；`freegg.mjs` 的 methods 增加 `id:'github', type:'oauth'`，authorize 打开 `${origin}/sign-in`，回调调用捕获。
3. 跑测试至绿；确认既有 `session`/`key` 方法行为不变（现有用例继续通过）。

### Task 4 — 打包与 smoke（离线）

1. 版本升到 0.13.1；README 补充 FreeGG GitHub 登录说明。
2. `npm run package:magpie` 生成 zip；`.superpowers/evidence/ajaxws-rollback-smoke.mjs <unpacked>`（改名为通用 smoke）验证 9 供应商加载且网络尝试为 0。
3. 证据写入 `.superpowers/evidence/freegg-github-login-{red,green,package}.log`。

### Task 5 — 提交推送

1. `git add` 指定文件，提交 `feat: add FreeGG GitHub sign-in with daily allowance`，推送 `origin main`。
2. 交付：提交 ID、已验证/未验证清单、实环境验收步骤（手动更新 → GitHub 登录 → 余额可见 → 次日看补贴到账）。

## 约束

- 不访问 freegg.app 做实时调用（除公开资源调查已完成）；cyber 类错误按既有规则硬停。
- 不读取真实账号文件；loopback fixture 使用假 token。
- 不改动其他 8 个供应商与 cyber-stop 补丁。
