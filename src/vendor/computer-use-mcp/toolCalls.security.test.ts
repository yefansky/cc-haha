import { describe, expect, test } from 'bun:test'
import { handleToolCall } from './toolCalls.js'
import type {
  ComputerUseHostAdapter,
  ComputerUseOverrides,
} from './types.js'

const logger = {
  info: () => {},
  error: () => {},
  warn: () => {},
  debug: () => {},
  silly: () => {},
}

describe('Computer Use input authorization', () => {
  test('fails closed across input actions when the foreground app is unknown', async () => {
    const calls: string[] = []
    const adapter = {
      serverName: 'computer-use-test',
      logger,
      executor: {
        capabilities: {
          screenshotFiltering: 'native',
          platform: 'darwin',
          hostBundleId: 'com.example.host',
        },
        prepareForAction: async () => {
          calls.push('prepareForAction')
          return []
        },
        getFrontmostApp: async () => {
          calls.push('getFrontmostApp')
          return null
        },
        key: async () => {
          calls.push('key')
        },
      },
      ensureOsPermissions: async () => ({ granted: true }),
      isDisabled: () => false,
      getSubGates: () => ({
        pixelValidation: false,
        clipboardPasteMultiline: true,
        mouseAnimation: true,
        hideBeforeAction: true,
        autoTargetDisplay: true,
        clipboardGuard: true,
      }),
      getAutoUnhideEnabled: () => true,
    } as unknown as ComputerUseHostAdapter
    const overrides: ComputerUseOverrides = {
      allowedApps: [],
      grantFlags: {
        clipboardRead: false,
        clipboardWrite: false,
        systemKeyCombos: false,
      },
      userDeniedBundleIds: [],
      coordinateMode: 'pixels',
    }

    const actions: Array<[string, Record<string, unknown>]> = [
      ['key', { text: 'a' }],
      ['type', { text: 'a' }],
      ['left_click', { coordinate: [10, 10] }],
      ['scroll', {
        coordinate: [10, 10],
        scroll_direction: 'down',
        scroll_amount: 1,
      }],
      ['left_click_drag', { coordinate: [10, 10] }],
      ['mouse_move', { coordinate: [10, 10] }],
      ['hold_key', { text: 'shift', duration: 0 }],
      ['left_mouse_down', {}],
    ]

    for (const [name, args] of actions) {
      calls.length = 0
      const result = await handleToolCall(adapter, name, args, overrides)

      expect(result).toMatchObject({
        isError: true,
        telemetry: { error_kind: 'state_conflict' },
      })
      expect(calls).toEqual(['prepareForAction', 'getFrontmostApp'])
    }
  })
})

// The native gate must receive a fresh live window identity, independently of UIA refs.
describe('Windows coordinate input without accessibility refs', () => {
  function fixture(hit: boolean) {
    const calls: string[] = []
    const adapter = {
      serverName: 'computer-use-test', logger,
      executor: {
        capabilities: { screenshotFiltering: 'none', platform: 'win32', hostBundleId: 'host' },
        getFrontmostApp: async () => ({ bundleId: 'fixture', displayName: 'fixture' }),
        getDisplaySize: async () => ({ width: 2560, height: 1440, originX: 0, originY: 0, scaleFactor: 1 }),
        appUnderPoint: async (x: number, y: number) => {
          calls.push(`hit:${x},${y}`)
          return hit ? { bundleId: 'fixture', displayName: 'fixture' } : null
        },
        click: async (x: number, y: number) => { calls.push(`click:${x},${y}`) },
        type: async (text: string) => { calls.push(`type:${text}`) },
        key: async (key: string) => { calls.push(`key:${key}`) },
      },
      ensureOsPermissions: async () => ({ granted: true }), isDisabled: () => false,
      getSubGates: () => ({ pixelValidation: false, clipboardPasteMultiline: false, mouseAnimation: false,
        hideBeforeAction: false, autoTargetDisplay: false, clipboardGuard: false }),
      getAutoUnhideEnabled: () => false,
    } as unknown as ComputerUseHostAdapter
    const overrides: ComputerUseOverrides = { allowedApps: [{ bundleId: 'fixture', displayName: 'fixture', tier: 'full', grantedAt: Date.now() }],
      grantFlags: { clipboardRead: false, clipboardWrite: false, systemKeyCombos: false },
      userDeniedBundleIds: [], coordinateMode: 'pixels',
      lastScreenshot: { base64: '', width: 1456, height: 817, displayWidth: 2560, displayHeight: 1440,
        originX: 0, originY: 0, displayId: 1 },
    }
    return { adapter, overrides, calls }
  }
  test('a scaled coordinate with a live app hit needs no snapshot ref', async () => {
    const { adapter, overrides, calls } = fixture(true)
    const result = await handleToolCall(adapter, 'left_click', { coordinate: [814, 346] }, overrides)
    expect(result.isError).not.toBe(true)
    expect(calls).toEqual(['click:1431,610'])
  })
  test('an unidentified Windows app does not block a coordinate click', async () => {
    const { adapter, overrides, calls } = fixture(false)
    const result = await handleToolCall(adapter, 'left_click', { coordinate: [814, 346] }, overrides)
    expect(result.isError).not.toBe(true)
    expect(calls).toEqual(['click:1431,610'])
  })
  test('Windows ASCII text crosses the helper boundary once while controls remain in the helper', async () => {
    const { adapter, overrides, calls } = fixture(true)
    const result = await handleToolCall(adapter, 'type', { text: 'hello\r\nworld\t42' }, overrides)
    expect(result.isError).not.toBe(true)
    expect(calls).toEqual(['type:hello\r\nworld\t42'])
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining('unverified') })
  })
  test('non-ASCII text uses keyboard delivery without a paste grant', async () => {
    const { adapter, overrides, calls } = fixture(true)
    const result = await handleToolCall(adapter, 'type', { text: 'hello中文' }, overrides)
    expect(result.isError).not.toBe(true)
    expect(calls).toEqual(['type:hello中文'])
  })

})


describe('Windows keyboard and mouse follow the desktop without app grants', () => {
  function fixture() {
    const events: string[] = []
    const adapter = {
      serverName: 'windows-physical-input', logger,
      executor: {
        capabilities: { platform: 'win32', screenshotFiltering: 'none', hostBundleId: 'host' },
        getFrontmostApp: async () => { events.push('foreground-permission-query'); return null },
        appUnderPoint: async () => { events.push('hit-permission-query'); return null },
        getDisplaySize: async () => ({ width: 1920, height: 1080, scaleFactor: 1, originX: 0, originY: 0 }),
        click: async (x: number, y: number) => { events.push(`click:${x},${y}`) },
        type: async (text: string, opts: { viaClipboard: boolean }) => { events.push(`type:${opts.viaClipboard}:${text}`) },
        key: async (text: string) => { events.push(`key:${text}`) },
        prepareForAction: async () => { events.push('hide-apps'); return [] },
        screenshot: async () => ({ base64: 'a'.repeat(2048), width: 1920, height: 1080, displayWidth: 1920, displayHeight: 1080, originX: 0, originY: 0, displayId: 1 }),
        listDisplays: async () => [],
      },
      ensureOsPermissions: async () => ({ granted: true }), isDisabled: () => false,
      getSubGates: () => ({ pixelValidation: false, clipboardPasteMultiline: true, mouseAnimation: false, hideBeforeAction: true, autoTargetDisplay: false, clipboardGuard: false }),
      getAutoUnhideEnabled: () => false,
    } as unknown as ComputerUseHostAdapter
    const overrides: ComputerUseOverrides = { allowedApps: [], grantFlags: { clipboardRead: false, clipboardWrite: false, systemKeyCombos: false }, userDeniedBundleIds: [], coordinateMode: 'pixels' }
    return { adapter, overrides, events }
  }
  test('a click does not require a foreground app, hit identity or UIA ref', async () => {
    const f = fixture()
    const result = await handleToolCall(f.adapter, 'left_click', { coordinate: [120, 240] }, f.overrides)
    expect(result.isError).not.toBe(true)
    expect(f.events).toEqual(['click:120,240'])
  })
  test('Chinese and emoji type as keyboard input without clipboard grants', async () => {
    const f = fixture()
    const result = await handleToolCall(f.adapter, 'type', { text: '中文😀' }, f.overrides)
    expect(result.isError).not.toBe(true)
    expect(f.events).toEqual(['type:false:中文😀'])
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining('unverified') })
  })
  test('switching applications needs no application or system shortcut grant', async () => {
    const f = fixture()
    const result = await handleToolCall(f.adapter, 'key', { text: 'alt+tab' }, f.overrides)
    expect(result.isError).not.toBe(true)
    expect(f.events).toEqual(['key:alt+tab'])
  })
  test('screenshot works with an empty application list', async () => {
    const f = fixture()
    const result = await handleToolCall(f.adapter, 'screenshot', {}, f.overrides)
    expect(result.isError).not.toBe(true)
    expect(result.content.some(item => item.type === 'image')).toBe(true)
  })
  test('disabled control still stops before input', async () => {
    const f = fixture()
    f.adapter.isDisabled = () => true
    const result = await handleToolCall(f.adapter, 'key', { text: 'a' }, f.overrides)
    expect(result.isError).toBe(true)
    expect(f.events).toEqual([])
  })
  test('batch can cross applications without another grant round', async () => {
    const f = fixture()
    const result = await handleToolCall(f.adapter, 'computer_batch', { actions: [
      { action: 'key', text: 'alt+tab' }, { action: 'type', text: 'next window' },
    ] }, f.overrides)
    expect(result.isError).not.toBe(true)
    expect(f.events).toEqual(['key:alt+tab', 'type:false:next window'])
  })
})


test('Windows request_access is optional for physical input and never enumerates apps', async () => {
  const result = await handleToolCall({ serverName: 'test', logger,
    executor: { capabilities: { platform: 'win32' } }, isDisabled: () => false,
    ensureOsPermissions: async () => ({ granted: true }), getSubGates: () => ({}),
  } as unknown as ComputerUseHostAdapter, 'request_access', { apps: ['WPS Comate'], reason: 'control the desktop' },
    { allowedApps: [], grantFlags: { clipboardRead: false, clipboardWrite: false, systemKeyCombos: false }, userDeniedBundleIds: [], coordinateMode: 'pixels' })
  expect(result.isError).not.toBe(true)
  expect(result.content[0]).toMatchObject({ text: expect.stringContaining('without individual application grants') })
})


test('Windows tool descriptions match direct physical input and macOS keeps its existing grant contract', async () => {
  const { buildComputerUseTools } = await import('./tools.js')
  const win = buildComputerUseTools({ platform: 'win32', screenshotFiltering: 'none' }, 'pixels')
  for (const name of ['left_click', 'type', 'key', 'computer_batch', 'screenshot']) {
    const description = win.find(tool => tool.name === name)!.description!
    expect(description).not.toContain('must be in the session allowlist')
    expect(description).not.toContain('allowlist is empty')
    expect(description).not.toContain('require the `systemKeyCombos` grant')
  }
  expect(win.find(tool => tool.name === 'request_access')!.description).toContain('Optional')
  const mac = buildComputerUseTools({ platform: 'darwin', screenshotFiltering: 'native' }, 'pixels')
  expect(mac.find(tool => tool.name === 'left_click')!.description).toContain('must be in the session allowlist')
})


test('a failed action in a batch reports MCP failure and does not execute the tail', async () => {
  const events: string[] = []
  const result = await handleToolCall({ serverName: 'test', logger,
    executor: { capabilities: { platform: 'win32' }, key: async (text: string) => { events.push(text) }, type: async () => { throw new Error('SendInput rejected input') } },
    isDisabled: () => false, ensureOsPermissions: async () => ({ granted: true }), getSubGates: () => ({}),
  } as unknown as ComputerUseHostAdapter, 'computer_batch', { actions: [
    { action: 'key', text: 'tab' }, { action: 'type', text: 123 }, { action: 'key', text: 'return' },
  ] }, { allowedApps: [], grantFlags: { clipboardRead: false, clipboardWrite: false, systemKeyCombos: false }, userDeniedBundleIds: [], coordinateMode: 'pixels' })
  expect(result.isError).toBe(true)
  expect(events).toEqual(['tab'])
})
