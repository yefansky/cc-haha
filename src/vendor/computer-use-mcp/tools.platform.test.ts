import { expect, test } from 'bun:test'
import { buildComputerUseTools } from './tools.js'
import { isNativeDesktopSupported } from '../../utils/computerUse/nativePlatform.js'

test('Windows tool schema omits application and keyboard grants while preserving macOS requests', () => {
  for (const [platform, arch] of [['darwin', 'x64'], ['darwin', 'arm64'], ['win32', 'arm64'], ['win32', 'x64']] as const) {
    const tools = buildComputerUseTools({ platform, arch, screenshotFiltering: 'none' }, 'pixels')
    const tool = tools
      .find(tool => tool.name === 'request_access')!
    const properties = tool.inputSchema.properties!
    expect(Object.hasOwn(properties, 'globalDesktop')).toBe(false)
    expect(tool.inputSchema.required).toEqual(platform === 'win32' ? ['reason'] : ['apps', 'reason'])
    expect(Object.hasOwn(properties, 'apps')).toBe(platform !== 'win32')
    expect(Object.hasOwn(properties, 'systemKeyCombos')).toBe(platform !== 'win32')
    for (const flag of ['clipboardRead', 'clipboardWrite']) {
      expect(Object.hasOwn(properties, flag)).toBe(true)
    }
    for (const legacy of ['hold_key', 'left_mouse_down', 'left_mouse_up', 'type']) expect(tools.some(tool => tool.name === legacy)).toBe(true)
  }
})

test('native engine support is narrower than the unchanged legacy platform support', () => {
  expect(isNativeDesktopSupported('win32', 'x64')).toBe(true)
  for (const [platform, arch] of [['win32', 'arm64'], ['win32', 'ia32'], ['darwin', 'x64'], ['darwin', 'arm64'], ['linux', 'x64']]) {
    expect(isNativeDesktopSupported(platform, arch)).toBe(false)
  }
})
