export const SITES = Object.freeze({
  xingchi: Object.freeze({
    id: "xingchi",
    name: "Xingchi",
    baseUrl: "https://api.xingchiapi.com/v1",
    panelSite: "https://xingchiapi.com",
    // 面板自带签到接口：/api/v1/user/checkin，令牌同面板会话。
    checkin: Object.freeze({ style: "panel" }),
  }),
  chatflowsai: Object.freeze({
    id: "chatflowsai",
    name: "ChatflowsAI",
    baseUrl: "https://ai.chatflowsai.com/v1",
    panelSite: "https://ai.chatflowsai.com",
    // 自定义签到页 /checkin/ 的接口，挂在站点根下而不是 /api/v1。
    checkin: Object.freeze({
      style: "custom",
      statusPath: "/api/checkin/status",
      claimPath: "/api/checkin",
    }),
    // 网关 /v1/usage 可能停用或只有 key 级读数；面板的 dashboard/stats
    // 是账号级 actual cost，计费卡片优先用它。
    panelUsageAuthoritative: true,
    // 只计用户亲自输入：工具续发永远不计。每会话滚动 1 小时最多 100 次，
    // 超过后本地拒绝并提示换窗口 / /new / /clear。
    turnLimit: Object.freeze({
      unit: "user",
      max: 100,
      windowMs: 60 * 60 * 1000,
      includeToolResults: false,
      modelActions: false,
    }),
  }),
  omniai: Object.freeze({
    id: "omniai",
    name: "OmniAI",
    baseUrl: "https://sub.omniai.cc/v1",
    panelSite: "https://sub.omniai.cc",
    checkin: Object.freeze({
      style: "custom",
      statusPath: "/api/checkin/status",
      claimPath: "/api/checkin",
    }),
  }),
  apifuli: Object.freeze({
    id: "apifuli",
    name: "Apifuli",
    baseUrl: "https://apifuli.com/v1",
    panelSite: "https://apifuli.com",
    // 面板里的兑换/签到：GET 状态与历史、POST 领取，路径在 /api/v1 下。
    checkin: Object.freeze({
      style: "redeem",
      statusPath: "/redeem/checkin",
      claimPath: "/redeem/checkin",
    }),
    // 签到状态接口实测常有数秒延迟，不能让通用的 3 秒窗口把签到卡片吞掉。
    panelTimeoutMs: 12000,
    // 该站只适配签到和常规供应商能力，不做轮次学习与历史封装。
    conversationLimits: false,
  }),
  apikeyCasa: Object.freeze({
    id: "apikey-casa",
    name: "Apikey Casa",
    baseUrl: "https://apikey.casa/v1",
    panelSite: "https://apikey.casa",
    // 与 Apifuli 同平台：GET/POST /api/v1/redeem/checkin。
    checkin: Object.freeze({
      style: "redeem",
      statusPath: "/redeem/checkin",
      claimPath: "/redeem/checkin",
    }),
    // 与 Apifuli 同平台，状态接口同样可能超过 3 秒。
    panelTimeoutMs: 12000,
    // 有签到，但不启用轮次学习与历史封装。
    conversationLimits: false,
    // magpie 的每日签到开关默认不含新供应商；这里在额度刷新时顺带补签。
    autoCheckin: true,
  }),
  qingxiang: Object.freeze({
    id: "qingxiang",
    name: "轻享AI",
    baseUrl: "https://gogo.aiqingxiang.xyz/v1",
    panelSite: "https://gogo.aiqingxiang.xyz",
    // 新版 Sub2API 签到接口：GET 状态，POST 领取，路径在 /api/v1 下。
    checkin: Object.freeze({
      style: "signin",
      statusPath: "/check-in/status",
      claimPath: "/check-in",
    }),
    // 只签到与常规供应商能力，不做轮次学习与历史封装。
    conversationLimits: false,
    // 面板 dashboard/stats 是账号级真实消耗，计费卡片以它为准。
    panelUsageAuthoritative: true,
    autoCheckin: true,
  }),
  openminds: Object.freeze({
    id: "openminds",
    name: "OpenMinds",
    baseUrl: "https://openminds.one/v1",
    panelSite: "https://openminds.one",
    // OpenMinds 的每日领取使用站点根路径下的 /claim/api 接口。
    checkin: Object.freeze({
      style: "claim",
      statusPath: "/claim/api/status",
      claimPath: "/claim/api/daily",
    }),
    conversationLimits: false,
    panelUsageAuthoritative: true,
  }),
  yonghe: Object.freeze({
    id: "yonghe",
    name: "雍和AI",
    baseUrl: "https://a.12300.top/v1",
    panelSite: "https://a.12300.top",
    panelIdentityPath: "/user/profile",
    // 站点公开签到组件使用 checked / today_amount，而不是 can_checkin。
    checkin: Object.freeze({
      style: "widget",
      statusPath: "/api/checkin/status",
      claimPath: "/api/checkin",
    }),
    conversationLimits: false,
    panelUsageAuthoritative: true,
    // 刷新目录只读模型列表，不发送用于探测工具能力的生成请求。
    probeTools: false,
    // 工具能力尚未确认；暂不向 Magpie 声明模型支持工具调用。
    toolCall: false,
  }),
})

export function resolveSite(id = "xingchi") {
  if (typeof id !== "string" || !Object.hasOwn(SITES, id)) {
    throw new Error(`不支持的站点：${String(id)}`)
  }
  return SITES[id]
}

export function siteAccount(result, site) {
  if (result?.type !== "success" || site.id === "xingchi") return result
  return { ...result, metadata: { ...result.metadata, site: site.id } }
}
