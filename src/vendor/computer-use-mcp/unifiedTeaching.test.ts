import { describe, expect, test } from 'bun:test'
import { bindSessionContext } from './mcpServer.js'
import type { ComputerUseHostAdapter, ComputerUseSessionContext, UnifiedTeachingCallbacks } from './types.js'

const shot = { base64: 'a'.repeat(2048), width: 100, height: 50, displayWidth: 200, displayHeight: 100, originX: -200, originY: -100, displayId: 1 }
function fixture(platform: 'win32' | 'darwin' = 'win32') {
  const calls: string[] = []
  let projected: typeof shot | undefined = shot
  let next: 'next' | 'exit' = 'next'
  const adapter = { serverName: 'teaching-fixture', logger: { info() {}, error() {}, warn() {}, debug() {}, silly() {} },
    isDisabled: () => false, ensureOsPermissions: async () => ({ granted: true }), getAutoUnhideEnabled: () => false,
    getSubGates: () => ({ pixelValidation: false, clipboardPasteMultiline: false, mouseAnimation: false, hideBeforeAction: false, autoTargetDisplay: false, clipboardGuard: false }),
    executor: { capabilities: { platform, screenshotFiltering: 'none', hostBundleId: 'host' },
      getDisplaySize: async () => ({ width: 200, height: 100, originX: -200, originY: -100, scaleFactor: 2 }),
      getFrontmostApp: async () => ({ bundleId: 'fixture', displayName: 'fixture' }), appUnderPoint: async () => null,
      click: async (x: number, y: number) => { calls.push(`legacy-click:${x},${y}`) },
      type: async () => { calls.push('legacy-type') }, screenshot: async () => { calls.push('legacy-screenshot'); return shot }, listDisplays: async () => [],
    },
  } as unknown as ComputerUseHostAdapter
  const teaching: UnifiedTeachingCallbacks = {
    prepare: async (actions, anchor) => { calls.push(`prepare:${actions.length}`); return { anchorLogical: anchor ? { x: -150, y: -80 } : undefined,
      execute: async () => { calls.push(`execute:${actions.length}`); return { content: [{ type: 'text', text: JSON.stringify({ completed: actions.map(a => ({ action: a.action, ok: true, output: 'sent' })), execution: { proof: 'one-plan' } }) }] } },
    } },
    observe: async () => { calls.push('observe'); return { content: [{ type: 'image', data: 'tail-image', mimeType: 'image/png' }], screenshot: shot } },
    cancel: async () => { calls.push('cancel') },
  }
  const ctx: ComputerUseSessionContext = { getAllowedApps: () => [{ bundleId: 'fixture', displayName: 'fixture', grantedAt: 1, tier: 'full' }],
    getGrantFlags: () => ({ clipboardRead: false, clipboardWrite: false, systemKeyCombos: false }),
    getUserDeniedBundleIds: () => [], getSelectedDisplayId: () => 1, getLastScreenshotDims: () => shot,
    getUnifiedScreenshot: () => projected, unifiedTeaching: teaching, onTeachStep: async req => { calls.push(`show:${req.anchorLogical?.x},${req.anchorLogical?.y}`); return { action: next } },
    onTeachWorking: () => { calls.push('working') },
  }
  return { calls, adapter, ctx, teaching, dispatch: bindSessionContext(adapter, 'pixels', ctx), setProjection: (s: typeof shot | undefined) => { projected = s }, exit: () => { next = 'exit' } }
}
const actions = [{ action: 'left_click', coordinate: [25, 10] }, { action: 'type', text: '中文' }]
const args = { explanation: 'read', next_preview: 'click and type', anchor: [25, 10], actions }
const body = (r: { content: Array<unknown> }) => JSON.parse((r.content[0] as { text: string }).text)

describe('host teaching callbacks through the real binder and vendor dispatcher', () => {
  test('Next executes the prepared whole sequence once and tail image uses unified observe', async () => {
    const f = fixture()
    const result = await f.dispatch('teach_step', args)
    expect(f.calls).toEqual(['prepare:2', 'show:-150,-80', 'working', 'execute:2', 'observe'])
    expect(body(result)).toMatchObject({ executed: 2, execution: { proof: 'one-plan' } })
    expect(result.content.some(c => c.type === 'image' && c.data === 'tail-image')).toBe(true)
  })
  test('Exit cancels without executing or observing', async () => {
    const f = fixture(); f.exit()
    const result = await f.dispatch('teach_step', args)
    expect(body(result)).toEqual({ exited: true })
    expect(f.calls).toEqual(['prepare:2', 'show:-150,-80', 'cancel'])
  })
  test('uncertain batch result stays uncertain and invokes original cancellation', async () => {
    const f = fixture()
    f.teaching.prepare = async () => ({ execute: async () => ({ isError: true, content: [{ type: 'text', text: JSON.stringify({ completed: [], remaining: null, unconfirmed_steps: 2, execution: { delivery: 'unknown', receipts: [] } }) }] }) })
    const result = await f.dispatch('teach_step', { ...args, anchor: undefined })
    expect(result.isError).toBe(true)
    expect(body(result)).toMatchObject({ remaining: null, unconfirmed_steps: 2, execution: { delivery: 'unknown' } })
    expect(body(result).failed).toBeUndefined()
    expect(f.calls).toEqual(['show:undefined,undefined', 'working', 'cancel'])
  })
  test('the authoritative screenshot getter returning empty cannot resurrect stale dims', async () => {
    const f = fixture(); f.ctx.unifiedTeaching = undefined; f.setProjection(undefined)
    await f.dispatch('left_click', { coordinate: [25, 10] })
    expect(f.calls).toEqual(['legacy-click:-175,-90'])
  })
  test('mac without callbacks preserves the original per-action path', async () => {
    const f = fixture('darwin'); f.ctx.unifiedTeaching = undefined; f.ctx.getUnifiedScreenshot = undefined
    const result = await f.dispatch('teach_step', { ...args, anchor: undefined, actions: [actions[0]] })
    expect(result.isError).not.toBe(true)
    expect(f.calls).toContain('legacy-click:-150,-80')
    expect(f.calls).toContain('legacy-screenshot')
    expect(f.calls).not.toContain('observe')
  })
  test('teach_batch prepares every source before Next and takes only one tail observation', async () => {
    const f = fixture()
    const result = await f.dispatch('teach_batch', { steps: [args, { ...args, explanation: 'second', actions: [actions[0]] }] })
    expect(result.isError).not.toBe(true)
    expect(f.calls).toEqual(['prepare:2', 'prepare:1', 'show:-150,-80', 'working', 'execute:2', 'show:-150,-80', 'working', 'execute:1', 'observe'])
    expect(body(result).stepsCompleted).toBe(2)
  })
  test('teach_batch failure stops before a second Next and preserves completed steps', async () => {
    const f = fixture(); let plan = 0
    f.teaching.prepare = async () => { const index = plan++; return { execute: async () => index === 0
      ? { content: [{ type: 'text', text: JSON.stringify({ completed: [{ action: 'type', ok: true, output: 'sent' }] }) }] }
      : { isError: true, content: [{ type: 'text', text: JSON.stringify({ completed: [], failed: { index: 0, action: 'type', output: 'not sent' }, remaining: 0, execution: { delivery: 'not_sent' } }) }] } } }
    const result = await f.dispatch('teach_batch', { steps: [0, 1, 2].map(() => ({ ...args, anchor: undefined })) })
    expect(result.isError).toBe(true)
    expect(body(result)).toMatchObject({ stepsCompleted: 1, stepFailed: 1, remaining: 0 })
    expect(body(result).results).toHaveLength(1)
    expect(f.calls.filter(call => call.startsWith('show:'))).toHaveLength(2)
    expect(f.calls.at(-1)).toBe('cancel'); expect(f.calls).not.toContain('observe')
  })
  test('Exit still releases a legacy held button through its original ledger', async () => {
    const f = fixture(); f.adapter.executor.getCursorPosition = async () => ({ x: -150, y: -80 })
    f.adapter.executor.mouseDown = async () => { f.calls.push('legacy-down') }
    f.adapter.executor.mouseUp = async () => { f.calls.push('legacy-up') }
    expect((await f.dispatch('left_mouse_down', {})).isError).not.toBe(true)
    f.exit(); await f.dispatch('teach_step', args)
    expect(f.calls).toEqual(['legacy-down', 'prepare:2', 'show:-150,-80', 'cancel', 'legacy-up'])
    expect((await f.dispatch('left_mouse_down', {})).isError).not.toBe(true)
    await f.dispatch('left_mouse_up', {})
  })
  test('abort during the Next wait cancels and never dispatches the prepared plan', async () => {
    const f = fixture(); f.ctx.isAborted = () => true
    await f.dispatch('teach_step', args)
    expect(f.calls).toEqual(['prepare:2', 'show:-150,-80', 'working', 'cancel'])
  })
  test('callbacks alone do not enable the currently unavailable teach UI', async () => {
    const f = fixture(); f.ctx.onTeachStep = undefined
    const result = await f.dispatch('teach_step', args)
    expect(result.isError).toBe(true); expect(f.calls).toEqual([])
    expect(result.telemetry?.error_kind).toBe('teach_mode_not_active')
  })
  test('clipboard flags remain independent through the binder; all clipboard methods here are fake', async () => {
    const f = fixture()
    f.adapter.executor.readClipboard = async () => { f.calls.push('fake-read'); return 'fixture clipboard' }
    f.adapter.executor.writeClipboard = async text => { f.calls.push(`fake-write:${text}`) }
    expect((await f.dispatch('read_clipboard', {})).isError).toBe(true)
    expect((await f.dispatch('write_clipboard', { text: 'fixture' })).isError).toBe(true)
    expect(f.calls).toEqual([])
    f.ctx.getGrantFlags = () => ({ clipboardRead: true, clipboardWrite: true, systemKeyCombos: false })
    expect((await f.dispatch('read_clipboard', {})).isError).not.toBe(true)
    expect((await f.dispatch('write_clipboard', { text: 'fixture' })).isError).not.toBe(true)
    expect(f.calls).toEqual(['fake-read', 'fake-write:fixture'])
  })

  test('a compatibility dispatcher plain-text failure remains visible without an invented failed index', async () => {
    const f = fixture()
    f.teaching.prepare = async () => ({ execute: async () => ({ isError: true, content: [{ type: 'text', text: 'Batch aborted before input (user interrupt).' }] }) })
    const result = await f.dispatch('teach_step', { ...args, anchor: undefined })
    expect(result.isError).toBe(true)
    expect(body(result)).toMatchObject({ executed: 0, remaining: null, error: 'Batch aborted before input (user interrupt).' })
    expect(body(result).failed).toBeUndefined()
    expect(f.calls.at(-1)).toBe('cancel')
  })

  test('a failed unified tail capture preserves the completed action receipts without retry', async () => {
    const f = fixture(); f.teaching.observe = async () => { f.calls.push('observe-error'); throw new Error('capture unavailable') }
    const result = await f.dispatch('teach_step', args)
    expect(result.isError).not.toBe(true)
    expect(body(result)).toMatchObject({ executed: 2, execution: { proof: 'one-plan' }, observation_error: 'capture unavailable' })
    expect(f.calls).toEqual(['prepare:2', 'show:-150,-80', 'working', 'execute:2', 'observe-error'])
    expect(result.screenshot).toBeUndefined()
  })

})
