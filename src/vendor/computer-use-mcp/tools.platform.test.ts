import { expect, test } from 'bun:test'
import { buildComputerUseTools } from './tools.js'
import { isNativeDesktopSupported } from '../../utils/computerUse/nativePlatform.js'

test('global desktop consent is exposed only on Windows', () => {
  for (const [platform, arch] of [['darwin', 'x64'], ['darwin', 'arm64'], ['win32', 'arm64'], ['win32', 'x64']] as const) {
    const tools = buildComputerUseTools({ platform, arch, screenshotFiltering: 'none' }, 'pixels')
    const tool = tools
      .find(tool => tool.name === 'request_access')!
    const properties = tool.inputSchema.properties!
    expect(Object.hasOwn(properties, 'globalDesktop')).toBe(platform === 'win32' && arch === 'x64')
    expect(tool.inputSchema.required).toEqual(['apps', 'reason'])
    for (const flag of ['clipboardRead', 'clipboardWrite', 'systemKeyCombos']) {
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
