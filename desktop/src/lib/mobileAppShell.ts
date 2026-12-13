/**
 * cc-haha 安卓 App 壳（mobile-app/MainActivity）会在 WebView 的 UA 末尾追加
 * `CcHahaMobile/<版本>`，并向网关来源注入 `ccHahaOpenExternal` 消息通道。
 * 点「系统浏览器」时走该通道，由壳调起外部浏览器；不要用 window.open，
 * 否则会在 App 内整页跳转且没有返回会话的按钮。
 */
export function isAndroidAppShell(
  userAgent: string = typeof navigator !== 'undefined' ? navigator.userAgent : '',
): boolean {
  return /(^|\s)CcHahaMobile\/\d+/.test(userAgent)
}

type OpenExternalBridge = { postMessage: (message: string) => void }

function getOpenExternalBridge(): OpenExternalBridge | null {
  if (typeof window === 'undefined') return null
  const bridge = (window as unknown as { ccHahaOpenExternal?: OpenExternalBridge }).ccHahaOpenExternal
  return bridge && typeof bridge.postMessage === 'function' ? bridge : null
}

/** App 壳内：交给安卓调起系统浏览器；否则退回 window.open。返回是否已交给壳。 */
export function openInAndroidSystemBrowser(url: string): boolean {
  if (!url || !isAndroidAppShell()) return false
  const bridge = getOpenExternalBridge()
  if (!bridge) return false
  try {
    bridge.postMessage(JSON.stringify({ type: 'open', url }))
    return true
  } catch {
    return false
  }
}
