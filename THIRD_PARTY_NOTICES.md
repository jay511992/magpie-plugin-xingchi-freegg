# 来源与许可

本插件以 `magpie-plugin-xingchi@0.11.0` 的 MIT 许可源码为基底，保留其多站点供应商、浏览器登录、协议适配、模型分组、额度、历史处理和 Codex 续接实现。原始版权声明为 `Copyright (c) 2026 postdare`，完整许可见 [LICENSE](LICENSE)。

基底包的项目地址：<https://github.com/kaipol/magpie-plugin-xingchi>。

本次在同一插件中新增 FreeGG provider，并为既有 OpenMinds provider 加入每日领取、状态确认和旧账号兼容处理。

AjaxWS 的 New API 适配在 `ajaxws.mjs` 独立实现；接口契约参考 [AjaxWS 公开前端](https://ai.ajaxws.xyz/profile) 与 [New API 个人设置文档](https://www.newapi.ai/en/docs/guide/feature-guide/user/personal-setting)。

以下项目由需求方提供，作为供应商接入与认证流程的参考；不单独注册已有的同名供应商：

- <https://github.com/2228293026/magpie-plugin-xingchi>
- <https://github.com/SorenBoot/magpie-plugin-openminds>
- <https://github.com/SorenBoot/magpie-plugin-omniai>
- <https://github.com/roiding/opencode-agentrouter-auth>

供应商名称、商标和站点服务属于各自权利人。本插件为社区项目。
