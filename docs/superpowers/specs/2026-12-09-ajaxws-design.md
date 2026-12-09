# AjaxWS 独立供应商

用户要求接入 `https://ai.ajaxws.xyz/profile` 的模型 API、余额和自动签到。最新授权允许访问和测试 AjaxWS，禁止测试 cyber；交付仅提交 GitHub，由用户手动更新。

## 接入方式

新增 `ajaxws` 供应商，模型地址 `https://ai.ajaxws.xyz/v1`，面板地址 `https://ai.ajaxws.xyz`。站点是 New API，不能套用现有 Sub2API 的 `/api/v1`、分组 Key 或登录会话流程。用单独的 `ajaxws.mjs` 实现，沿用宿主的供应商、认证、余额、签到与目录钩子。

考虑了直接复用雍和AI、扩展 FreeGG 和独立适配三条路径。独立适配保留现有账号行为，并能支持 New API 的钱包写入签到；这是实现选择。用户已选择独立供应商并明确要求余额与自动签到。

## 凭据与模型

- 模型 API Key 只访问同源 `/v1/` 路径，不跟随重定向，不修改用户请求协议，不主动生成工具探测请求。
- 浏览器登录为主要入口，支持用户在独立临时 Chrome/Edge 窗口完成 GitHub 或账号登录；模型 Key 可留空，自动读取账号已有 Token，手填 Key 优先。
- 缺 Key 时只读 `/api/token/?p=N&size=100` 列表及 `/api/token/{id}` 详情，选择启用、未过期的 Token，优先 `default` 分组；只采纳完整未遮罩 Key，不创建或修改 Token。兼容数组列表和 `{ items, total }` 分页；未返回 `total` 时逐页读取，遇少于 100 项的短页或空页结束，有 `total` 时按累计项数确认列表完整。
- 登录和续期返回补齐后的模型凭据；既有无 Key 面板账号在目录或 loader 使用前，通过宿主账号锁读取最新账号并持久化补齐结果，保留其他调用方已加入的 Key。普通发现失败保留已轮换的 Cookie 与余额/签到会话，在目录和余额视图说明模型错误；明确 cyber 或取消不被吞掉。
- 面板登录结果使用宿主保留 `panelToken` 的保存分支，模型 Key 单独保存；模型请求总由插件拦截，缺少模型 Key 时直接拒绝，避免宿主使用面板令牌。
- 本站用户界面没有可用的安全访问令牌入口，不能要求用户创建长期访问令牌。已有面板令牌输入保留为兼容方式，不提供缺失入口的指引。
- New API 使用短期 access_token 和 HttpOnly `new_api_refresh` cookie。浏览器登录轮询本次临时窗口的同源刷新 cookie，发现后先冻结页面、重新取得最终 cookie、关闭窗口，再由插件发送一次 `POST /api/user/auth/refresh` 接管会话。无需读取 localStorage 或依赖前端模块编号，也不从用户现有浏览器读取凭据。
- 刷新携带同源 Origin、刷新 cookie 和已知 `X-Auth-Session`；验证账号 ID、会话 SID、到期时间及轮换 cookie。刷新 cookie 只发送到同源认证刷新路径，不用于模型或普通资料请求。宿主的 auth.refresh 负责在账号锁内续期和保存，插件不重复加锁或在 401 后隐式重试。续期失败或无法采纳响应时返回 `signIn: expired`，要求重新登录，阻止宿主用旧 Cookie 自动重复刷新。
- 目录只读 `GET /v1/models`。已知模型的规格复用插件原有模型元数据；未知模型使用通用规格，真实能力未实测。

## 余额与签到

公开前端确认 `GET /api/user/self`、`GET /api/status`、`GET /api/user/checkin?month=YYYY-MM` 和 `POST /api/user/checkin`。余额由 `quota` 与 `quota_per_unit` 换算，显示方式沿用站点 USD、CNY、CUSTOM 或 TOKENS 设置。签到读取 `enabled`、`stats.checked_in_today`，奖励读取 `quota_awarded`，累计次数不当作连续天数。

签到先核对账号，再读取站点设置和当天状态。已签或关闭时不提交，验证码开启时返回人工处理。每次执行最多一次 POST，不跟随重定向；请求结果不明时只读确认，同一日内不自动重发。并发签到共用同一次执行，提交前在宿主账号锁内保存当天去重记录；无法锁定或持久化时不提交。余额刷新只读。

每日自动执行由 Magpie 现有每日签到开关调度，新增账号后需开启该开关并保持 Magpie 运行。2026-12-09 读取真实站点 `/api/status` 确认 `checkin_enabled=true`、`captcha_enabled=true`；当时配置下调度提示人工验证码，不能宣称无需人工即可领取。

## 错误和交付

任何明确的 `cyber_policy` 分类立即停止。模型路径返回 Magpie 可识别的 `cyber_policy` 错误，去掉重试建议；面板错误同样报告该分类。不做自动重试或替代请求。模型、目录、余额与签到共用持久化停止标记，用户确认后重新添加账号凭据恢复；保存失败会提示关闭该账号。Magpie 核心路由是否完全终止 failover 仍未运行验证。

发布修订 `0.14.2`，更新文档和登录 fixture。只运行明确排除 cyber 的 AjaxWS 定向用例和打包 smoke；不运行涉及其他供应商/cyber 的全套。更新后的真实账号模型目录、模型调用、领取和次日调度若未完成，交付明确列出。只提交并推送 GitHub，不安装、不重启 Magpie。
