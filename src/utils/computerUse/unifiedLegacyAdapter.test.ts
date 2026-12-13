import { describe, expect, test } from 'bun:test'
import { createUnifiedCoordinator } from './unifiedCoordinator.js'
import { UnifiedComputerUseError } from './unifiedProtocol.js'
import { createUnifiedLegacyAdapter } from './unifiedLegacyAdapter.js'
import { bindSessionContext } from '../../vendor/computer-use-mcp/mcpServer.js'
import type { AgentDesktopInput } from '../../vendor/computer-use-mcp/agentDesktopProtocol.js'
import type { CuCallToolResult } from '../../vendor/computer-use-mcp/toolCalls.js'
import type { ComputerUseHostAdapter, ComputerUseSessionContext } from '../../vendor/computer-use-mcp/types.js'

const capture = { coordinate_space: 'screen_physical_pixels', bounds: { x: -200, y: -100, width: 200, height: 100 },
  target: { kind: 'display', index: 0, id: 'left' }, displays: [{ id: 'left', bounds: { x: -200, y: -100, width: 200, height: 100 }, scale: 2, is_primary: false }] }
const json = (value: unknown): CuCallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })
const body = (r: CuCallToolResult | undefined) => { expect(r).toBeDefined(); return JSON.parse((r!.content[0] as { text: string }).text) }
function fixture() {
  const coordinator = createUnifiedCoordinator('legacy-session')
  const native: AgentDesktopInput[] = [], legacy: { name: string; args: unknown }[] = []
  let failure: 'none' | 'partial' | 'missing' = 'none', held = false, cancelled = 0
  const nativeExecutor = async (input: AgentDesktopInput): Promise<CuCallToolResult> => {
    native.push(input)
    if (input.command === 'screenshot') return { ...json({ ok: true, data: { width: 100, height: 50, capture } }), content: [...json({ ok: true, data: { width: 100, height: 50, capture } }).content, { type: 'image', data: 'native-image', mimeType: 'image/png' }] }
    if (failure === 'missing') return json({ ok: false, error: { code: 'TIMEOUT', message: 'result lost' } })
    const entries = JSON.parse(input.args![0]!) as { command: string }[]
    return json({ ok: failure === 'none', data: { results: entries.slice(0, failure === 'partial' ? 2 : undefined).map((_, index) => failure === 'partial' && index === 1
      ? { ok: false, error: { code: 'SENDINPUT', message: 'partial', details: { input: { requested_events: 4, accepted_events: 1 } } } }
      : { ok: true, data: { disposition: { delivery: 'delivered_unverified' } } }) } })
  }
  const legacyDispatcher = async (name: string, args: unknown) => { legacy.push({ name, args }); return json({ completed: [{ action: 'legacy', ok: true, output: 'compat' }] }) }
  const options = { coordinator, nativeExecutor, legacyDispatcher, coordinateMode: 'pixels' as const,
    getSelectedDisplayId: () => 1, hasHeldInput: () => held, cancel: async () => { cancelled++ } }
  return { coordinator, native, legacy, options, adapter: createUnifiedLegacyAdapter(options), setFailure: (value: typeof failure) => { failure = value }, setHeld: () => { held = true }, cancelled: () => cancelled }
}
const sequence = [{ action: 'left_click', coordinate: [25, 10] }, { action: 'type', text: '中文' }, { action: 'key', text: 'ctrl+a', repeat: 2 }]

describe('legacy adapter calling the production coordinator', () => {
  test('legacy screenshot and unified point share source and negative-origin conversion once', async () => {
    const f = fixture()
    await f.adapter.dispatch('screenshot', {})
    const observed = f.coordinator.session.getCurrentObservation()!
    expect(observed.session_id).toBe('legacy-session')
    await f.coordinator.execute('computer_click', { target: { kind: 'point', observation_id: observed.observation_id, x: 25, y: 10 } }, f.options.nativeExecutor)
    expect(JSON.parse(f.native[1]!.args![0]!)[0].args.xy).toBe('-150,-80')
    expect(f.legacy).toEqual([])
  })
  test('new screenshot feeds old click and ordinary old actions are one native batch', async () => {
    const f = fixture()
    await f.coordinator.execute('computer_observe', { kind: 'screenshot' }, f.options.nativeExecutor)
    expect((await f.adapter.dispatch('left_click', { coordinate: [25, 10] }))?.content[0]).toMatchObject({ text: 'Mouse click sent; its effect in the application is unverified.' })
    f.native.length = 0
    const result = body(await f.adapter.dispatch('computer_batch', { actions: sequence }))
    expect(f.native).toHaveLength(1)
    const entries = JSON.parse(f.native[0]!.args![0]!)
    expect(entries.map((e: { command: string }) => e.command)).toEqual(['mouse-click', 'text-input', 'press', 'press'])
    expect(entries[0].args.xy).toBe('-150,-80')
    expect(result.completed.map((v: { action: string }) => v.action)).toEqual(['left_click', 'type', 'key'])
    expect(f.legacy).toEqual([])
  })
  test('no screenshot pointer, unported capabilities and real held state explicitly preselect compatibility', async () => {
    const f = fixture()
    expect(await f.adapter.dispatch('left_click', { coordinate: [25, 10] })).toBeUndefined()
    await f.coordinator.execute('computer_observe', { kind: 'screenshot' }, f.options.nativeExecutor)
    for (const name of ['hold_key', 'left_click_drag', 'zoom', 'read_clipboard', 'write_clipboard', 'open_application', 'mouse_move', 'wait'])
      expect(await f.adapter.dispatch(name, {})).toBeUndefined()
    expect(await f.adapter.dispatch('computer_batch', { actions: [sequence[0], { action: 'hold_key', text: 'shift', duration: 1 }] })).toBeUndefined()
    f.setHeld()
    expect(await f.adapter.dispatch('screenshot', {})).toBeUndefined()
    expect(await f.adapter.dispatch('type', { text: 'held sequence' })).toBeUndefined()
    expect(f.native).toHaveLength(1)
  })
  test('actions and steps are explicit; simultaneous shapes never reach either executor', async () => {
    const f = fixture()
    const result = await f.adapter.dispatch('computer_batch', { actions: sequence, steps: [{ action: 'type', text: 'x' }] })
    expect(result?.isError).toBe(true)
    expect(body(result).execution.error.delivery).toBe('not_sent')
    expect(f.native).toEqual([]); expect(f.legacy).toEqual([])
    expect(await f.adapter.dispatch('computer_batch', { steps: [{ action: 'type', text: 'new' }] })).toBeUndefined()
  })
  test('partial and missing native evidence are preserved without compatibility replay', async () => {
    const f = fixture()
    await f.adapter.dispatch('screenshot', {})
    f.setFailure('partial')
    const partial = body(await f.adapter.dispatch('computer_batch', { actions: sequence }))
    expect(partial).toMatchObject({ completed: [{ action: 'left_click' }], failed: { index: 1, action: 'type' }, remaining: 1 })
    expect(partial.execution.receipts[1].delivery).toBe('unknown')
    f.setFailure('missing')
    const missing = body(await f.adapter.dispatch('computer_batch', { actions: sequence }))
    expect(missing).toMatchObject({ completed: [], remaining: null, unconfirmed_steps: 3 })
    expect(missing.failed).toBeUndefined()
    expect(f.native).toHaveLength(3); expect(f.legacy).toEqual([])
  })
  test('prepared teaching point rejects a replaced observation before sending and keeps original anchor', async () => {
    const f = fixture(); await f.adapter.dispatch('screenshot', {})
    const step = await f.adapter.teaching.prepare(sequence, [25, 10])
    expect(step.anchorLogical).toEqual({ x: -150, y: -80 })
    await f.adapter.dispatch('screenshot', {})
    const result = await step.execute()
    expect(result.isError).toBe(true)
    expect(body(result).execution.error).toMatchObject({ code: 'observation_stale', delivery: 'not_sent' })
    expect(f.native).toHaveLength(2); expect(f.legacy).toEqual([])
  })
  test('normalized coordinates preselect compatibility instead of guessing image pixels', async () => {
    const f = fixture(); await f.adapter.dispatch('screenshot', {})
    const adapter = createUnifiedLegacyAdapter({ ...f.options, coordinateMode: 'normalized_0_100' })
    expect(await adapter.dispatch('left_click', { coordinate: [25, 10] })).toBeUndefined()
    const step = await adapter.teaching.prepare(sequence, [25, 10])
    expect(step.legacyAnchor).toBe(true)
    await step.execute()
    expect(f.native).toHaveLength(1); expect(f.legacy[0]!.name).toBe('computer_batch')
  })
  test('legacy scroll direction names map to native wheel steps with the correct sign in one batch', async () => {
    const f = fixture(); await f.adapter.dispatch('screenshot', {})
    f.native.length = 0
    const actions = [{ action: 'left_click', coordinate: [25, 10] }, { action: 'scroll', coordinate: [25, 10], scroll_direction: 'up', scroll_amount: 3 },
      { action: 'scroll', coordinate: [25, 10], scroll_direction: 'down', scroll_amount: 2 }, { action: 'type', text: 'after scrolling' }]
    expect((await f.adapter.dispatch('computer_batch', { actions }))?.isError).not.toBe(true)
    expect(f.native).toHaveLength(1)
    const entries = JSON.parse(f.native[0]!.args![0]!)
    expect(entries[1]).toMatchObject({ command: 'mouse-wheel', args: { x: -150, y: -80, dx: 0, dy: 3 } })
    expect(entries[2]).toMatchObject({ command: 'mouse-wheel', args: { dx: 0, dy: -2 } })
  })
  test('single migrated actions keep the original leading user output and attach evidence separately', async () => {
    const f = fixture(); await f.adapter.dispatch('screenshot', {})
    const result = await f.adapter.dispatch('type', { text: 'hello' })
    expect(result!.content[0]).toMatchObject({ type: 'text', text: 'Text input sent; insertion in the application is unverified. Check the field before submitting; do not resend blindly.' })
    expect(JSON.parse((result!.content[1] as { text: string }).text).execution.receipts[0].delivery).toBe('delivered')
  })

  test('the production teaching join keeps the native image source and sends one batch after Next', async () => {
    const f = fixture(); await f.adapter.dispatch('screenshot', {})
    let captureImports = 0, shown = 0
    const host = { serverName: 'teaching-join', logger: { info() {}, error() {}, warn() {}, debug() {}, silly() {} }, isDisabled: () => false,
      ensureOsPermissions: async () => ({ granted: true }), getAutoUnhideEnabled: () => false, getSubGates: () => ({}),
      executor: { capabilities: { platform: 'win32', screenshotFiltering: 'none', hostBundleId: 'host' } },
    } as unknown as ComputerUseHostAdapter
    const context: ComputerUseSessionContext = { getAllowedApps: () => [], getGrantFlags: () => ({ clipboardRead: false, clipboardWrite: false, systemKeyCombos: false }),
      getUserDeniedBundleIds: () => [], getSelectedDisplayId: () => undefined, getUnifiedScreenshot: () => f.coordinator.getLegacyScreenshot(),
      onUnifiedScreenshot: shot => { captureImports++; f.coordinator.recordLegacyScreenshot(shot) }, unifiedTeaching: f.adapter.teaching,
      onTeachStep: async req => { shown++; expect(req.anchorLogical).toEqual({ x: -150, y: -80 }); expect(f.native).toHaveLength(1); return { action: 'next' } },
    }
    const dispatch = bindSessionContext(host, 'pixels', context)
    const result = await dispatch('teach_step', { explanation: 'read', next_preview: 'do', anchor: [25, 10], actions: sequence })
    expect(result.isError).not.toBe(true); expect(shown).toBe(1)
    expect(f.native.map(input => input.command)).toEqual(['screenshot', 'batch', 'screenshot'])
    expect(body(result).executed).toBe(3)
    expect(f.coordinator.session.getCurrentObservation()!.image!.capture.target.kind).toBe('display')
    expect(captureImports).toBe(0); expect(f.legacy).toEqual([])
  })
  test('compatibility screenshot and no-image coordinate input use the real binder projection semantics', async () => {
    const f = fixture(); const points: Array<[number, number]> = []
    const shot = { base64: 'x'.repeat(2048), width: 100, height: 50, displayWidth: 200, displayHeight: 100, originX: -200, originY: -100, displayId: 9 }
    const host = { serverName: 'compat-join', logger: { info() {}, error() {}, warn() {}, debug() {}, silly() {} }, isDisabled: () => false,
      ensureOsPermissions: async () => ({ granted: true }), getAutoUnhideEnabled: () => false, getSubGates: () => ({}),
      executor: { capabilities: { platform: 'win32', screenshotFiltering: 'none', hostBundleId: 'host' }, screenshot: async () => shot, listDisplays: async () => [],
        getDisplaySize: async () => ({ width: 200, height: 100, originX: -200, originY: -100, scaleFactor: 2 }),
        click: async (x: number, y: number) => { points.push([x, y]) } },
    } as unknown as ComputerUseHostAdapter
    const context: ComputerUseSessionContext = { getAllowedApps: () => [], getGrantFlags: () => ({ clipboardRead: false, clipboardWrite: false, systemKeyCombos: false }),
      getUserDeniedBundleIds: () => [], getSelectedDisplayId: () => 9, getUnifiedScreenshot: () => f.coordinator.getLegacyScreenshot(),
      onUnifiedScreenshot: shot => { f.coordinator.recordLegacyScreenshot(shot) },
    }
    const dispatch = bindSessionContext(host, 'pixels', context)
    await dispatch('left_click', { coordinate: [25, 10] })
    expect(points).toEqual([[-175, -90]])
    await dispatch('screenshot', {})
    expect(f.coordinator.session.getCurrentObservation()!.image!.capture).toMatchObject({ source: 'legacy_windows', target: { kind: 'legacy_display', display_id: 9 } })
    expect(await f.adapter.dispatch('left_click', { coordinate: [25, 10] })).toBeUndefined()
    await dispatch('left_click', { coordinate: [25, 10] })
    expect(points[1]).toEqual([-150, -80]); expect(f.native).toEqual([])
  })
  test('host screenshot callback is used and a failed observe never attaches an older screenshot', async () => {
    const f = fixture(); await f.adapter.dispatch('screenshot', {})
    let observations = 0
    const adapter = createUnifiedLegacyAdapter({ ...f.options, observeScreenshot: async () => { observations++; return { ...json({ ok: false }), isError: true } } })
    const result = await adapter.dispatch('screenshot', {})
    expect(observations).toBe(1); expect(result!.isError).toBe(true); expect(result!.screenshot).toBeUndefined()
    expect(f.native).toHaveLength(1)
  })

  test('a controls observation replacing a screenshot cannot reinterpret old implicit points as cold display pixels', async () => {
    const f = fixture(); await f.adapter.dispatch('screenshot', {})
    f.coordinator.session.recordControls({ snapshot_id: 'new-controls' })
    const result = await f.adapter.dispatch('left_click', { coordinate: [25, 10] })
    expect(result!.isError).toBe(true)
    expect(body(result).execution.error).toMatchObject({ code: 'observation_stale', delivery: 'not_sent' })
    expect(f.native).toHaveLength(1); expect(f.legacy).toEqual([])
    const cold = fixture(); cold.coordinator.session.recordControls({ snapshot_id: 'first-controls' })
    expect(await cold.adapter.dispatch('left_click', { coordinate: [25, 10] })).toBeUndefined()
    expect(cold.native).toEqual([])
  })
  test('compatibility teaching fixes the image source before Next and never falls through after replacement', async () => {
    const f = fixture(); await f.adapter.dispatch('screenshot', {})
    const step = await f.adapter.teaching.prepare([{ action: 'hold_key', text: 'shift', duration: 1 }], [25, 10])
    await f.adapter.dispatch('screenshot', {})
    const result = await step.execute()
    expect(result.isError).toBe(true)
    expect(body(result).execution.error.delivery).toBe('not_sent')
    expect(f.native).toHaveLength(2); expect(f.legacy).toEqual([])
  })
  test('an invalidated real legacy capture is stale instead of reverting to cold display coordinates', async () => {
    const f = fixture()
    f.coordinator.recordLegacyScreenshot({ base64: 'legacy-image', width: 100, height: 50, displayWidth: 200, displayHeight: 100, originX: -200, originY: -100, displayId: 9 })
    f.coordinator.session.invalidateObservation('window changed')
    const result = await f.adapter.dispatch('left_click', { coordinate: [25, 10] })
    expect(result!.isError).toBe(true)
    expect(body(result).execution.error.code).toBe('observation_stale')
    expect(f.native).toEqual([]); expect(f.legacy).toEqual([])
  })

  test('a host capture source rejection is structured and never sent through compatibility', async () => {
    const f = fixture()
    const adapter = createUnifiedLegacyAdapter({ ...f.options, observeScreenshot: async () => { throw new UnifiedComputerUseError('bad_args', 'selected display not found') } })
    const result = await adapter.dispatch('screenshot', {})
    expect(result!.isError).toBe(true)
    expect(body(result).execution.error).toMatchObject({ code: 'bad_args', delivery: 'not_sent' })
    expect(f.native).toEqual([]); expect(f.legacy).toEqual([])
  })
  test('unported coordinate actions and mixed batches also reject a replaced image source', async () => {
    const f = fixture(); await f.adapter.dispatch('screenshot', {})
    f.coordinator.session.recordControls({ snapshot_id: 'replaced-controls' })
    for (const name of ['mouse_move', 'left_click_drag', 'scroll', 'zoom']) {
      const result = await f.adapter.dispatch(name, { coordinate: [25, 10], region: [0, 0, 20, 10] })
      expect(result!.isError).toBe(true); expect(body(result).execution.error.delivery).toBe('not_sent')
    }
    expect((await f.adapter.dispatch('computer_batch', { actions: [sequence[1], { action: 'mouse_move', coordinate: [25, 10] }] }))!.isError).toBe(true)
    expect(f.native).toHaveLength(1); expect(f.legacy).toEqual([])
  })
  test('a legacy sequence beyond native batch capacity remains available through preselected compatibility', async () => {
    const f = fixture()
    expect(await f.adapter.dispatch('computer_batch', { actions: [{ action: 'key', text: 'a', repeat: 100 }, { action: 'key', text: 'b' }] })).toBeUndefined()
    expect(f.native).toEqual([]); expect(f.legacy).toEqual([])
  })

  test('a teaching tail with real legacy held state preselects a recorded compatibility capture', async () => {
    const f = fixture(); f.setHeld()
    await f.adapter.teaching.observe()
    expect(f.native).toEqual([])
    expect(f.legacy).toEqual([{ name: 'screenshot', args: {} }])
  })

  test('a prepared native teaching plan stops not_sent when legacy held state appears before Next', async () => {
    const f = fixture()
    const step = await f.adapter.teaching.prepare([{ action: 'type', text: 'owned text' }])
    f.setHeld()
    const result = await step.execute()
    expect(result.isError).toBe(true)
    expect(body(result)).toMatchObject({ completed: [], remaining: 1, execution: { error: { code: 'unsupported', delivery: 'not_sent' } } })
    expect(f.native).toEqual([]); expect(f.legacy).toEqual([])
  })
  test('real teach_batch down then type stops the preplanned native step and releases the original held ledger', async () => {
    const f = fixture(); let held = false, dispatch: ReturnType<typeof bindSessionContext>
    const calls: string[] = []
    const adapter = createUnifiedLegacyAdapter({ ...f.options, hasHeldInput: () => held,
      legacyDispatcher: async (name, args) => { calls.push(`legacy:${name}`); return dispatch(name, args) },
      cancel: async () => { calls.push('cancel') },
    })
    const host = { serverName: 'held-transition-join', logger: { info() {}, error() {}, warn() {}, debug() {}, silly() {} },
      isDisabled: () => false, ensureOsPermissions: async () => ({ granted: true }), getAutoUnhideEnabled: () => false, getSubGates: () => ({}),
      executor: { capabilities: { platform: 'win32', screenshotFiltering: 'none', hostBundleId: 'host' },
        getCursorPosition: async () => ({ x: 0, y: 0 }), mouseDown: async () => { held = true; calls.push('down') },
        mouseUp: async () => { held = false; calls.push('up') }, type: async () => { calls.push('legacy-type') },
        screenshot: async () => { calls.push('unexpected-screenshot'); throw new Error('failed steps must not capture') }, listDisplays: async () => [],
      },
    } as unknown as ComputerUseHostAdapter
    const context: ComputerUseSessionContext = { getAllowedApps: () => [], getGrantFlags: () => ({ clipboardRead: false, clipboardWrite: false, systemKeyCombos: false }),
      getUserDeniedBundleIds: () => [], getSelectedDisplayId: () => undefined, getUnifiedScreenshot: () => f.coordinator.getLegacyScreenshot(),
      onUnifiedScreenshot: shot => { f.coordinator.recordLegacyScreenshot(shot) }, unifiedTeaching: adapter.teaching, onTeachStep: async () => ({ action: 'next' }),
    }
    dispatch = bindSessionContext(host, 'pixels', context)
    try {
      const result = await dispatch('teach_batch', { steps: [
        { explanation: 'hold', next_preview: 'hold', actions: [{ action: 'left_mouse_down' }] },
        { explanation: 'type', next_preview: 'type', actions: [{ action: 'type', text: 'owned text' }] },
      ] })
      expect(result.isError).toBe(true)
      expect(body(result)).toMatchObject({ stepsCompleted: 1, stepFailed: 1, execution: { error: { code: 'unsupported', delivery: 'not_sent' } } })
      expect(body(result).results).toHaveLength(1)
      expect(calls).toEqual(['legacy:computer_batch', 'down', 'cancel', 'up'])
      expect(held).toBe(false); expect(f.native).toEqual([])
    } finally { if (held) await dispatch('left_mouse_up', {}) }
  })

})
