# Xingchi 多站点 + FreeGG

在 Magpie 中用一个插件管理十个供应商。基于 `magpie-plugin-xingchi@0.11.0`，保留原有七个供应商及其多账号、浏览器登录、模型分组、余额、签到和协议处理，并支持 FreeGG、雍和AI 与 AjaxWS。

## 安装

```sh
magpie plugin add github:jay511992/magpie-plugin-xingchi-freegg
magpie plugin login freegg
magpie plugin login openminds
magpie plugin login yonghe
magpie plugin login ajaxws
```

已有 Xingchi 或 OpenMinds 插件时，先用 `magpie plugin list` 查看安装状态，再选择由本插件服务的供应商，例如：

```sh
magpie plugin use magpie-plugin-xingchi-freegg openminds
magpie plugin use magpie-plugin-xingchi-freegg xingchi
```

对其余需要切换的供应商执行相同命令。供应商 ID 保持不变，既有账号继续使用；旧插件可保留作为回滚项。需要切回时，用同一命令指定旧插件名称。

## 十个供应商分别保存账号

| 供应商 ID | 站点 | 登录方式与签到 |
| --- | --- | --- |
| `xingchi` | [星驰](https://xingchiapi.com) | 浏览器、API Key、网页令牌；原有面板签到 |
| `chatflowsai` | [ChatflowsAI](https://ai.chatflowsai.com) | 同上；原有自定义签到 |
| `omniai` | [OmniAI](https://sub.omniai.cc) | 同上；原有自定义签到 |
| `apifuli` | [Apifuli](https://apifuli.com) | 同上；原有兑换签到 |
| `apikey-casa` | [Apikey Casa](https://apikey.casa) | 同上；额度刷新时保留自动补签 |
| `qingxiang` | [轻享AI](https://gogo.aiqingxiang.xyz) | 同上；额度刷新时保留自动补签 |
| `openminds` | [OpenMinds](https://openminds.one) | 浏览器、API Key、网页令牌；新增每日领取 |
| `freegg` | [FreeGG](https://freegg.app) | 长期只读令牌查询余额；独立模型 API Key |
| `yonghe` | [雍和AI](https://a.12300.top/dashboard) | 浏览器、API Key、网页令牌；站点签到组件接口 |
| `ajaxws` | [AjaxWS](https://ai.ajaxws.xyz/profile) | Chrome/Edge 浏览器登录，自动读取已有模型 Key、余额及每日签到 |

登录命令为 `magpie plugin login <供应商 ID>`。模型前缀也是对应 ID，例如 `openminds/…`、`yonghe/…`。原七站和雍和AI 以邮箱区分同站多账号；早期保存在 `xingchi` 下、带有站点元数据的账号仍按原站点路由。

原七站和雍和AI 的浏览器登录会打开独立 Chrome/Edge 窗口，使用临时 profile。登录后插件读取网页会话和可用模型 Key；登录过程可能创建缺少的分组 Key，或为插件创建的未分组 Key 补上分组。仅刷新模型目录不会创建 Key。

可通过 `XINGCHI_BROWSER` 指定浏览器，通过 `XINGCHI_PROFILE` 指定临时 profile 的父目录。

## FreeGG：余额令牌与模型 Key 分开添加

- **长期只读令牌（余额）**：填写 FreeGG 安全设置生成的长期令牌。插件读取 `/api/user/self`，结合 `/api/status` 的 `quota_per_unit` 显示本人 USD 余额。
- **模型 API Key（模型调用）**：单独填写模型 Key，验证实时 `/v1/models` 目录。该 Key 不用于面板余额查询。

余额账号不提供模型目录。模型账号需要查余额时，再添加只读令牌账号。FreeGG 的签到钩子当前返回 `inactive`；本插件未实现 FreeGG 领取接口。

模型请求只能发往配置的同源模型路径；跨域或面板路径会被拒绝，不自动跟随重定向。

## 雍和AI：独立账号、模型目录与每日签到

```sh
magpie plugin login yonghe
```

选择“雍和AI 浏览器登录”或“网页令牌”可以保存面板会话，读取余额及签到状态；只填 API Key 的账号可用于模型，但不能签到。网页令牌同样支持下文的 `access_token` / `refresh_token` JSON。

面板地址为 `https://a.12300.top`，模型地址为 `https://a.12300.top/v1`。供应商 ID 和模型前缀为 `yonghe`。个人面板请求带 `X-User-UI-Request: 1`，会话续期、签到和模型接口不带这个头。

签到按站点公开组件适配：先读 `GET /api/checkin/status` 的 `enabled`、`checked`、`today_amount`；已签、关闭或状态异常时不提交。可领取时发送一次 `POST /api/checkin`，奖励按网页标签显示为人民币余额；请求失败或遇到重定向不自动重发。请求结果不明时，应先核对网站记录。

需要每日自动签到时，在 Magpie 的雍和AI 账号设置中开启每日签到，并保持 Magpie 运行。普通余额刷新不提交签到。模型目录刷新只读取列表，不发送工具能力探测请求；雍和AI 不启用轮次学习、历史封装或 Codex 自动续接。

## AjaxWS：模型 API、余额与自动签到

```sh
magpie plugin login ajaxws
```

登录时选择“AjaxWS 浏览器登录（余额与每日签到）”，模型 API Key 可留空。插件随后打开独立 Chrome/Edge 窗口，请在该窗口完成 GitHub 或账号登录和验证码；登录完成后返回 Magpie，等待账号添加成功。插件自动读取账号已有的启用、未过期 API Token，优先选择 `default` 分组，并从详情取得完整模型 Key；不会创建或修改 Token。需要指定某个 Key 时可手动填写，插件优先使用手填值。未安装 Chrome/Edge 时，可设置 `XINGCHI_BROWSER` 指向浏览器可执行文件。

已登录但模型列表为空的账号，更新到 `0.14.2` 后刷新 AjaxWS 模型目录即可，无需重新登录。插件会补齐并保存已有模型 Key。账号没有可用 Token 或读取失败时，模型目录及余额视图会显示原因，余额与签到会话仍保留；可在网站创建 API Token 后再次刷新，或选择“AjaxWS 模型 API Key”添加已有 Key。

只调用模型时，选择“AjaxWS 模型 API Key”。模型 Key 不用于查询面板余额或签到；网页会话也不会作为模型 Key。该站使用 New API 短期网页令牌和 HttpOnly 会话 Cookie；插件在刚打开的独立浏览器窗口接手会话，并用同源 refresh 接口自动续期。没有可创建安全访问令牌的入口，无需准备这类令牌；已有面板访问令牌的账号仍可用“AjaxWS 已有面板令牌（兼容方式）”登录。登录失败、会话被撤销或续期结果无法确认时，需要在 Magpie 对 AjaxWS 重新登录。

模型前缀为 `ajaxws/…`，模型地址为 `https://ai.ajaxws.xyz/v1`。缺 Key 时先只读 `/api/token/` 列表及 `/api/token/{id}` 详情，再用模型 Key 读取 `GET /v1/models`，不发送生成或工具能力探测请求。模型请求使用原始协议，不进行历史封装、轮次学习或 Codex 自动续接；凭据只发往配置的同源模型路径，不跟随重定向。

余额读取 `GET /api/user/self` 的 `quota`，按 `GET /api/status` 的 `quota_per_unit` 和币种设置换算。USD、CNY、自定义货币及原始额度显示保持与站点设置一致；无法确认换算信息时报告错误。

在 Magpie 的 AjaxWS 账号设置里开启每日签到，并保持 Magpie 运行。每次签到先核对账号，再读 `GET /api/user/checkin` 的 `stats.checked_in_today`。已签或关闭时不提交；可领取时只发送一次 `POST /api/user/checkin`。余额刷新不触发签到。

站点要求验证码时，自动签到会提示人工到网页完成。2026-12-09 读取站点设置为 `captcha_enabled=true`，当时每日领取需要人工完成验证码；签到开关启用、验证码关闭后才可自动领取。插件在提交前保存当天的去重状态，结果不明时只读确认，当天不再自动提交。奖励按余额的币种换算；结果不明时请先核对网站记录。

遇到明确的 `cyber_policy`，当前请求立即停止并上报该分类，不把重试建议交给调用方。模型、签到与余额查询共用保存的停止状态；需要恢复时，由用户确认后重新添加对应账号凭据。若停止状态无法保存，会提示关闭该账号，避免重启后自动继续。

## OpenMinds：沿用旧账号，新增每日领取

已有账号无需迁移。插件兼容旧的 `metadata.accessToken`、`metadata.refreshToken`、`metadata.email`，以及 API 类型账号的 `key` 和浏览器账号的 `access`。

新增账号可选择浏览器登录或网页令牌。网页令牌支持裸 `access_token` 或以下 JSON：

```json
{"access_token":"…","refresh_token":"…"}
```

在已登录的站点控制台复制：

```js
copy(JSON.stringify({
  access_token: localStorage.getItem("auth_token"),
  refresh_token: localStorage.getItem("refresh_token")
}))
```

将 JSON 粘到“网页 access_token”中。API Key 可填写本人已有 Key；留空时沿用上游的自动选择/配置分组 Key 流程。只有模型 Key、没有网页会话的账号不能签到。

在 Magpie 的 OpenMinds 账号设置中开启每日签到，并在需要调度时保持 Magpie 运行。

每次领取先验证账号身份，再读取 `GET /claim/api/status`。已领取、暂停、余额已满时不提交。可领取时最多发送一次 `POST /claim/api/daily`，随后通过 GET 确认；即使 POST 响应丢失，也不会自动重发。结果不明时会提示“已提交，结果尚未确认”，请先查询网站记录。

会话返回 401 时，插件使用刷新令牌续期并核对邮箱，写回时在宿主账号锁内保留最新模型 Key。OpenMinds 的 `/api/v1/` 面板请求包含 `X-User-UI-Request: 1`；领取接口和模型接口不带这个头。

## 原有协议与对话能力继续保留

- 原七站保留 Responses 协议改写、UA 预设、模型分组与倍率、实时目录和工具能力探测。目录刷新可能发出小型模型探测请求，消耗以站点计费为准。
- Xingchi 等启用对话限制的站点保留动态轮次学习、原文历史封装和高预算下的追加式冻结。Apifuli、Apikey Casa、轻享AI、OpenMinds、雍和AI 不启用轮次学习与历史封装。
- ChatflowsAI 保留每会话滚动一小时 100 次用户输入限制；回复按流式增量转发，不等待整段回复结束。
- 原七站与雍和AI 的模型规格和推理选项沿用基底；雍和AI 不发送工具能力探测请求，也暂不向 Magpie 声明模型支持工具调用。FreeGG 仅使用实时目录，通用规格为 `128000` 上下文、`32768` 输出。实际能力与额度以上游为准。
- AjaxWS 使用实时目录，已知模型复用插件模型规格和推理选项，未知模型使用 `128000` 上下文、`32768` 输出；不主动探测工具能力，实际支持情况以上游为准。

```sh
magpie plugin options magpie-plugin-xingchi-freegg '{"userAgent":"opencode","historyPacking":true,"preserveMax":true,"codexAutoHandoff":false,"codexAutoOpen":true}'
```

`bufferChatflowsStream` 已移除，旧配置中保留该字段也会被忽略。

`userAgent` 可选 `opencode`、`claude`、`cline`、`cursor`、`omp`、`pi`、`kilo`、`roo` 或完整字符串。顶层 `baseUrl`、`panelBaseUrl` 仍只覆盖 Xingchi，不会改道其他站点。

FreeGG 地址可单独设置为 `sites.freegg` 的 `panelBaseUrl`、`apiBaseUrl`、`baseUrl`；地址须为 HTTPS，本机测试可用 loopback HTTP。

AjaxWS 地址可通过 `sites.ajaxws.panelBaseUrl` 与 `sites.ajaxws.baseUrl` 单独配置，不受顶层 Xingchi 地址覆盖。

### 可选的 Codex 自动续接

保留 [Codex Stop 钩子示例](examples/codex-handoff.hooks.json) 和 `scripts/codex-handoff.mjs`。此功能需要将插件作为本地绝对路径登记；脚本与 Magpie 使用的插件必须是同一目录。

将示例合并到已有的 Codex `hooks.json`，把 `<PLUGIN_DIRECTORY>` 替换为实际插件目录，再开启 `codexAutoHandoff`。`--all-projects` 覆盖原七站的本机 Codex 会话；可替换为单个项目目录以缩小范围。FreeGG 和雍和AI 不参与此上限学习与续接。

续接依据已观察到的有效轮次预算创建只读新会话，只传递选中的文字摘录，不自动带入图片和全部工具输出。`codexAutoOpen: false` 可禁止自动打开。关闭 `codexAutoHandoff` 即停止自动续接。AjaxWS 不参与此功能。

## 开发、打包与验收

需要 Node.js 22+。运行时没有新增第三方依赖。

```sh
node --test --test-skip-pattern='cyber|uncertain' tests/ajaxws.test.mjs tests/ajaxws-browser.test.mjs
npm run package:magpie
node scripts/ajaxws-smoke.mjs <dist/magpie-package.json中的directory>
```

Windows 打包脚本生成 npm TGZ、ZIP 和可安装目录，位置记录在 `dist/magpie-package.json`。

宿主测试自动发现本机 Magpie 的 Bun 和插件宿主，也可设置 `MAGPIE_BUN`、`MAGPIE_HOST`。它使用独立临时账号文件，网络仅连接本地 HTTP fixture；未安装宿主时该项会跳过。设置 `MAGPIE_PLUGIN_UNDER_TEST` 可检查解压后的打包目录或实际安装目录。测试记录放在系统临时目录，或 `MAGPIE_TEST_OUTPUT` 指定的目录。

`0.14.2` 的 AjaxWS 定向验证通过 35 个本地 fixture 用例，覆盖不手填 Key 的登录、旧账号自动补齐、Token 筛选与分页、会话轮换与失效、取消、凭据分离、余额换算、并发签到、验证码和重复提交保护。其中 4 个新增分页回归覆盖无 `total` 的数组与对象列表、后页 `default` 优先和空尾页。

解压包 smoke 通过首 100 个 Token 不可用、后页才有可用 Key 的登录场景，并核对旧账号保存、余额、已签到时不提交、目录和模型请求。以上验证使用本地 fixture，不包含 cyber 场景。更新后的真实账号模型目录、模型调用、领取到账和次日调度仍需按下列 AjaxWS 清单验收。

### 真实环境验收清单

- [ ] Magpie 插件页显示本插件，十个供应商均可见；各供应商的服务来源选择本插件。
- [ ] 原七站既有账号仍能读取对应站点余额和模型，不出现重复供应商或跨站账号覆盖。
- [ ] ChatflowsAI 长回复逐步显示，工具调用可正常续发；旧配置中的 `bufferChatflowsStream: true` 不会恢复整段等待。
- [ ] FreeGG 只读令牌显示正确余额；单独添加模型 Key 后能读取目录并完成一次模型请求。
- [ ] OpenMinds 旧账号无需重登即可读取余额；当天未领取时手动执行一次，并核对网站记录和到账金额。
- [ ] 再次执行 OpenMinds 签到显示已领取；暂停或余额已满时不提交领取。
- [ ] 网页会话过期后续期仍属于同一账号，模型 Key 保持正确；保持 Magpie 运行，核对次日调度。
- [ ] 雍和AI 账号独立显示余额和签到状态；刷新模型目录不产生模型生成请求，余额刷新不提交签到。
- [ ] 用户允许实际领取后，核对雍和AI 签到到账与当天再次签到的已领取状态；开启每日签到后核对次日调度。
- [ ] 已有 AjaxWS 账号手动更新到 `0.14.2` 后刷新模型目录，确认自动出现 `ajaxws/…` 模型，余额、币种和当天状态仍正确。
- [ ] 新增 AjaxWS 账号选择“浏览器登录”，模型 Key 留空，在新窗口完成 GitHub 或账号登录，确认自动读取已有 Token 并显示模型；不需要安全访问令牌。
- [ ] AjaxWS 网页会话自动续期后仍属于同一账号，模型 Key 保持正确。
- [ ] AjaxWS 验证码开启时显示人工处理；在网站完成签到后，Magpie 显示已签到。
- [ ] 站点关闭验证码并允许自动领取时，核对单次签到到账与当日去重；开启每日签到、保持 Magpie 运行后核对次日调度。
- [ ] 使用自动读取的本人 AjaxWS 模型 Key 完成一次普通请求；验收不触发 cyber 场景。

来源与 MIT 许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 和 [LICENSE](LICENSE)。
