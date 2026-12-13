export function cyberPolicyResponse(payload, site, status) {
  const error = payload?.response?.error ?? payload?.error ?? payload
  const classified = [payload, error].some(value =>
    [value?.err_type, value?.type, value?.code].includes("cyber_policy"))
  const message = typeof error?.message === "string" ? error.message : ""
  const chatflowsCyber = site.id === "chatflowsai" && status === 400 &&
    /站点出错了[，,\s]*请稍后重试[；;，,\s]*多次出现请联系管理员/.test(message)
  if (!classified && !chatflowsCyber) return undefined
  // The host keeps HTTP status/body, but drops custom properties on thrown errors.
  // Keep error.type for Magpie's err_type extraction; never forward the retry advice.
  return Response.json({
    err_type: "cyber_policy",
    error: {
      type: "cyber_policy", code: "cyber_policy", err_type: "cyber_policy",
      message: "cyber_policy: 请求已终止，等待用户明确指示。",
    },
  }, { status: 400 })
}
