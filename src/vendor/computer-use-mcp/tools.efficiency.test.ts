import { expect, test } from 'bun:test'
import { buildComputerUseTools } from './tools.js'
import { handleToolCall } from './toolCalls.js'
import type { ComputerUseHostAdapter, ComputerUseOverrides } from './types.js'

const tools = (filtering: 'none' | 'native' = 'none') => buildComputerUseTools({
  platform: filtering === 'none' ? 'win32' : 'darwin', screenshotFiltering: filtering,
}, 'pixels')

test('screenshot discovery keeps the legacy flag but no longer promises an unimplemented saved path', async () => {
  const shot = {
    base64: Buffer.alloc(2048, 7).toString('base64'), width: 100, height: 100,
    displayWidth: 100, displayHeight: 100, displayId: 7, originX: 0, originY: 0,
  }
  const captures: unknown[] = []
  const adapter = {
    serverName: 'efficiency-fixture',
    logger: { info() {}, error() {}, warn() {}, debug() {}, silly() {} },
    isDisabled: () => false,
    ensureOsPermissions: async () => ({ granted: true }),
    getSubGates: () => ({ autoTargetDisplay: false, hideBeforeAction: false }),
    executor: {
      capabilities: { platform: 'win32', screenshotFiltering: 'none', hostBundleId: 'fixture-host' },
      screenshot: async (options: unknown) => { captures.push(options); return shot },
      listDisplays: async () => [],
    },
  } as unknown as ComputerUseHostAdapter
  const overrides: ComputerUseOverrides = {
    allowedApps: [{ bundleId: 'fixture-app', displayName: 'Fixture', tier: 'full' }],
    grantFlags: { clipboardRead: false, clipboardWrite: false, systemKeyCombos: false },
    userDeniedBundleIds: [], coordinateMode: 'pixels', selectedDisplayId: 7,
  }
  // Historical callers may still supply the ignored field; no disk-saving
  // behavior exists behind it. Tool discovery must not promise a saved path.
  const result = await handleToolCall(adapter, 'screenshot', { save_to_disk: true }, overrides)
  expect(result.isError).not.toBe(true)
  expect(result.content).toEqual([{ type: 'image', mimeType: 'image/jpeg', data: shot.base64 }])
  expect(captures).toEqual([{ allowedBundleIds: ['fixture-app'], displayId: 7 }])
  for (const name of ['screenshot', 'zoom']) {
    const tool = tools().find(tool => tool.name === name)!
    expect(tool.inputSchema.properties).toHaveProperty('save_to_disk')
    const saveOption = tool.inputSchema.properties!.save_to_disk as { type: string; description: string }
    expect(saveOption.type).toBe('boolean')
    expect(saveOption.description).toMatch(/deprecated.*reserved/i)
    expect(saveOption.description).toMatch(/does not.*saved.*path/i)
    expect(saveOption.description).toMatch(/explicitly available authorized/i)
    expect(JSON.stringify(tool)).not.toContain('Returns the saved path')
  }
})

test('screenshot guidance distinguishes absent image delivery from an observed wrong display on both filtering modes', () => {
  for (const filtering of ['none', 'native'] as const) {
    const screenshot = tools(filtering).find(tool => tool.name === 'screenshot')!
    const description = screenshot.description!
    expect(description).toMatch(/selected display/i)
    expect(description).toMatch(/inline image/i)
    expect(description).toMatch(/text-only preview does not mean.*attachment is missing/i)
    expect(description).toMatch(/inspect the returned image attachment first/i)
    expect(description).toMatch(/no image.*delivery/i)
    expect(description).toMatch(/not.*wrong monitor/i)
    if (filtering === 'native') {
      expect(description).toMatch(/if a structured desktop inspection tool is available.*current snapshot refs/i)
      expect(description).toMatch(/new snapshot after UI changes.*stale refs/i)
    } else {
      expect(description).toMatch(/coordinates and computer_batch/i)
      expect(description).toMatch(/when the next action needs new information/i)
    }
    expect(description).not.toMatch(/primary display/i)
    const switchDisplay = tools(filtering).find(tool => tool.name === 'switch_display')!
    expect(switchDisplay.description).toMatch(/visible image.*different monitor/i)
  }
})

test('batch discovery marks the model observation boundary without changing available actions', () => {
  const batch = tools().find(tool => tool.name === 'computer_batch')!
  expect(batch.description).toMatch(/only after the whole batch/i)
  expect(batch.description).toMatch(/end the batch.*observe/i)
  expect(batch.description).toContain('PRE-BATCH full-screen screenshot')
  const action = (batch.inputSchema.properties!.actions as any).items.properties.action
  expect(action.enum).toContain('screenshot')
  expect(action.enum).toContain('left_click')
  expect(batch.inputSchema.required).toEqual(['actions'])
})
