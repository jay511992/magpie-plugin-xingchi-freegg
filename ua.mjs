// ua-switcher 插件只接管 chat 请求（宿主 chat.headers 钩子）。本插件直发的
// 模型目录、工具探测、面板登录/余额/签到请求不走那个钩子，需要自带网关放行
// 的客户端 UA；统一使用 Codex CLI 同款格式，OS/架构段按本机动态拼装。
import { randomUUID } from "node:crypto"
import os from "node:os"

const OS_TYPE = { Windows_NT: "Windows", Darwin: "macOS", Linux: "Linux" }[os.type()] ?? os.type()
const RUST_ARCH = { x64: "x86_64", arm64: "aarch64", ia32: "x86" }[process.arch] ?? process.arch
const TERMINAL = process.env.TERM_PROGRAM ||
  (process.env.WT_SESSION || os.platform() === "win32" ? "WindowsTerminal" : "xterm-256color")

export const CODEX_USER_AGENT = `codex_cli_rs/0.164.0 (${OS_TYPE} ${os.release()}; ${RUST_ARCH}) ${TERMINAL}`

// 真实 codex_cli_rs 启动时生成一个临时窗口 UUID，并在整个生命周期里随请求
// 发送 originator / x-codex-window-id / session-id 指纹头；严格的网关
// （如开启 codex_cli_only 的 Sub2API）会校验这套指纹。这里在插件模块加载
// 时生成一次，行为与真实客户端一致。
const CODEX_SESSION_ID = randomUUID()

export const CODEX_FINGERPRINT_HEADERS = {
  originator: "codex_cli_rs",
  "x-codex-window-id": CODEX_SESSION_ID,
  "session-id": CODEX_SESSION_ID,
}

// 预设仅保留透传通道：预设名或完整 UA 透传给盲区请求；其余一律 Codex CLI。
export function resolveBlindUserAgent(option) {
  const value = String(option ?? "").trim()
  return value || CODEX_USER_AGENT
}
