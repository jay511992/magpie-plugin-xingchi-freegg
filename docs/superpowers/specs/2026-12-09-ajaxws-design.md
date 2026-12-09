# AjaxWS 独立供应商

用户要求接入 `https://ai.ajaxws.xyz/profile` 的模型 API、余额和自动签到，继续禁止测试、实号登录、实际签到和模型调用。

## 接入方式

新增 `ajaxws` 供应商，模型地址 `https://ai.ajaxws.xyz/v1`，面板地址 `https://ai.ajaxws.xyz`。站点是 New API，不能套用现有 Sub2API 的 `/api/v1`、分组 Key 或登录会话流程。用单独的 `ajaxws.mjs` 实现，沿用宿主的供应商、认证、余额、签到与目录钩子。

考虑了直接复用雍和AI、扩展 FreeGG 和独立适配三条路径。独立适配保留现有账号行为，并能支持 New API 的钱包写入签到；这是实现选择。用户已选择独立供应商并明确要求余额与自动签到。

## 凭据与模型

- 模型 API Key 只访问同源 `/v1/` 路径，不跟随重定向，不修改用户请求协议，不主动生成工具探测请求。
- 面板访问令牌读取本人资料及签到；可在同一账号额外填写模型 Key。只填面板令牌的账号不提供模型目录。
- 面板登录结果使用宿主保留 `panelToken` 的保存分支，模型 Key 单独保存；模型请求总由插件拦截，缺少模型 Key 时直接拒绝，避免宿主使用面板令牌。
- 推荐长期访问令牌，权限为 `profile:read`、`wallet:read`、`wallet:write`。不自动创建 Key 或访问令牌；不沿用 Sub2API 的浏览器 localStorage 登录方式。
- 目录只读 `GET /v1/models`。已知模型的规格复用插件原有模型元数据；未知模型使用通用规格，真实能力未实测。

## 余额与签到

公开前端确认 `GET /api/user/self`、`GET /api/status`、`GET /api/user/checkin?month=YYYY-MM` 和 `POST /api/user/checkin`。余额由 `quota` 与 `quota_per_unit` 换算，显示方式沿用站点 USD、CNY、CUSTOM 或 TOKENS 设置。签到读取 `enabled`、`stats.checked_in_today`，奖励读取 `quota_awarded`，累计次数不当作连续天数。

签到先核对账号，再读取站点设置和当天状态。已签或关闭时不提交，验证码开启时返回人工处理。每次执行最多一次 POST，不跟随重定向；请求结果不明时只读确认，同一日内不自动重发。并发签到共用同一次执行，提交前在宿主账号锁内保存当天去重记录；无法锁定或持久化时不提交。余额刷新只读。

每日自动执行由 Magpie 现有每日签到开关调度，新增账号后需开启该开关并保持 Magpie 运行。

## 错误和交付

任何明确的 `cyber_policy` 分类立即停止。模型路径返回 Magpie 可识别的 `cyber_policy` 错误，去掉重试建议；面板错误同样报告该分类。不做自动重试或替代请求。模型、目录、余额与签到共用持久化停止标记，用户确认后重新添加账号凭据恢复；保存失败会提示关闭该账号。Magpie 核心路由是否完全终止 failover 仍未运行验证。

新增文件进入发布清单，更新十个供应商的注册 fixture、文档和版本。仅静态通读、差异审查和清单核对；不运行测试、smoke、登录、签到或模型请求。沿用本会话先提交 GitHub、再更新插件并重启 Magpie 的授权；实际业务和次日调度留为未验证项。
