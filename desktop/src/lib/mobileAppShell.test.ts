import { afterEach, describe, expect, it, vi } from 'vitest'
import { isAndroidAppShell, openInAndroidSystemBrowser } from './mobileAppShell'

afterEach(() => { vi.restoreAllMocks(); delete (window as any).ccHahaOpenExternal })

describe('mobileAppShell', () => {
  it('detects CcHahaMobile UA', () => {
    expect(isAndroidAppShell('Mozilla CcHahaMobile/1')).toBe(true)
    expect(isAndroidAppShell('Mozilla Chrome/124')).toBe(false)
  })
  it('posts open message through the Android bridge', () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('x CcHahaMobile/1')
    const postMessage = vi.fn()
    ;(window as any).ccHahaOpenExternal = { postMessage }
    expect(openInAndroidSystemBrowser('https://example.com/a')).toBe(true)
    expect(postMessage).toHaveBeenCalledWith(JSON.stringify({ type: 'open', url: 'https://example.com/a' }))
  })
  it('returns false without bridge so caller can fall back', () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('x CcHahaMobile/1')
    expect(openInAndroidSystemBrowser('https://example.com/a')).toBe(false)
  })
})
