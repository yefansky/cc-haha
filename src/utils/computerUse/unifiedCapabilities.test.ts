import { expect, test } from 'bun:test'
import { createUnifiedCoordinator } from './unifiedCoordinator.js'
import { parseUnifiedToolInput } from './unifiedProtocol.js'
import { createUnifiedCapabilities } from './unifiedCapabilities.js'

const capture = { coordinate_space: 'screen_physical_pixels', bounds: { x: -1920, y: 100, width: 1920, height: 1080 }, target: { kind: 'display', index: 1, id: 'secondary' }, window: { id: 'w-1', pid: 1, bounds: { x: -1800, y: 100, width: 800, height: 700 } }, displays: [{ id: 'secondary', bounds: { x: -1920, y: 100, width: 1920, height: 1080 }, scale: 1.5, is_primary: false }] } as const
const result = (data: unknown, command = 'batch') => ({ content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, command, data }) }] })

test('explicit desktop scope clears window before even a failed screenshot without returning to cold pixels', async () => {
  const coordinator = createUnifiedCoordinator('scope')
  coordinator.session.recordScreenshot({ width: 960, height: 540, capture })
  await coordinator.execute('computer_observe', { kind: 'screenshot', scope: 'desktop' }, async input => {
    expect(input.args).not.toContain('--target-window-id')
    return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, command: 'screenshot', error: { code: 'CAPTURE', message: 'failed' } }) }] }
  })
  expect(coordinator.session.getTarget()).toBeUndefined()
  expect(() => coordinator.session.getLegacyPointerObservation()).toThrow('observation_stale')
})

test('native plan carries the exact current capture including menu facts in one execution', async () => {
  const coordinator = createUnifiedCoordinator('guard'), calls: unknown[] = []
  const observation = coordinator.session.recordScreenshot({ width: 960, height: 540, capture: { ...capture, surfaces: [{ kind: 'menu', window_id: 'menu-1', bounds: { x: -1800, y: 100, width: 100, height: 100 } }] } })
  const output = await coordinator.execute('computer_batch', { observation_id: observation.observation_id, steps: [{ action: 'click', target: { kind: 'point', observation_id: observation.observation_id, x: 100, y: 50 } }, { action: 'type', text: '中文' }] }, async (input, binding) => {
    calls.push(input)
    expect<unknown>(binding).toEqual({ observation_id: observation.observation_id, capture: observation.image!.capture })
    return result({ results: [1, 2].map(() => ({ ok: true, data: { disposition: { delivery: 'delivered_unverified' } } })) })
  })
  expect(JSON.parse(output.content[0]!.type === 'text' ? output.content[0]!.text : '{}').ok).toBe(true)
  expect(calls).toHaveLength(1)
})

test('formal capability schemas reject mixed modes, unsupported held targets and model-owned guard', () => {
  expect(parseUnifiedToolInput('computer_window', { action: 'activate', window_id: 'w-1' })).toEqual({ action: 'activate', window_id: 'w-1' })
  expect(parseUnifiedToolInput('computer_key', { keys: 'Shift', hold_ms: 500 })).toHaveProperty('hold_ms', 500)
  for (const [name, args] of [
    ['computer_wait', { ms: 500, text: 'ready' }], ['computer_key', { keys: 'Shift', hold_ms: 100, repeat: 1 }],
    ['computer_key', { keys: 'Shift', hold_ms: 100, window_id: 'w-1' }], ['computer_clipboard', { action: 'read', text: 'secret' }],
    ['computer_observe', { kind: 'controls', scope: 'desktop' }], ['computer_mouse', { action: 'up', observation: {} }],
  ] as const) expect(() => parseUnifiedToolInput(name, args)).toThrow()
})

test('predictable pause and mouse move retain one native batch with real pause completion evidence', async () => {
  const coordinator = createUnifiedCoordinator('pause'), calls: unknown[] = []
  const observation = coordinator.session.recordScreenshot({ width: 960, height: 540, capture })
  const output = await coordinator.execute('computer_batch', { observation_id: observation.observation_id, steps: [{ action: 'wait', ms: 500 }, { action: 'move', target: { kind: 'point', observation_id: observation.observation_id, x: 100, y: 50 } }] }, async input => {
    calls.push(input)
    expect(JSON.parse(input.args![0]!)).toEqual([{ command: 'wait', args: { ms: 500 } }, { command: 'mouse-move', args: { xy: '-1720,200' } }])
    return result({ results: [{ ok: true, data: { waited_ms: 500 } }, { ok: true, data: { disposition: { delivery: 'delivered_unverified' } } }] })
  })
  expect(JSON.parse(output.content[0]!.type === 'text' ? output.content[0]!.text : '{}')).toMatchObject({ ok: true, completed: 2, remaining: 0 })
  expect(calls).toHaveLength(1)
})

test('a source-free pause-only batch does not bind or refresh an invalidated image', async () => {
  const coordinator = createUnifiedCoordinator('source-free-pause')
  const observation = coordinator.session.recordScreenshot({ width: 960, height: 540, capture })
  coordinator.session.invalidateObservation('window_changed:focus-window')
  let calls = 0
  const output = await coordinator.execute('computer_batch', { steps: [{ action: 'wait', ms: 0 }] }, async (input, binding) => {
    calls++
    expect(binding).toBeUndefined()
    expect(input.headed).toBe(false)
    expect(JSON.parse(input.args![0]!)).toEqual([{ command: 'wait', args: { ms: 0 } }])
    return result({ results: [{ ok: true, data: { waited_ms: 0 } }] })
  })
  expect(JSON.parse(output.content[0]!.type === 'text' ? output.content[0]!.text : '{}')).toMatchObject({ ok: true, completed: 1, remaining: 0 })
  expect(calls).toBe(1)
  expect(() => coordinator.session.assertCurrentObservation(observation.observation_id)).toThrow('observation_stale')
})

function fixture() {
  const coordinator = createUnifiedCoordinator('compat'), native: unknown[] = [], legacy: Array<{ name: string; args: unknown }> = []
  const observation = coordinator.session.recordScreenshot({ width: 960, height: 540, capture })
  const capabilities = createUnifiedCapabilities({ coordinator, hasHeldInput: () => false, nativeExecutor: async input => { native.push(input); return result({}) }, legacyDispatcher: async (name, args) => { legacy.push({ name, args }); return { content: [{ type: 'text', text: 'Input sent' }] } } })
  const target = { kind: 'point' as const, observation_id: observation.observation_id, x: 100, y: 50 }
  return { coordinator, capabilities, observation, target, native, legacy }
}

test('mixed compatibility-only batch preselects one old plan, maps units and never sends native first', async () => {
  const { capabilities, observation, target, native, legacy } = fixture()
  const output = await capabilities.dispatch('computer_batch', { observation_id: observation.observation_id, steps: [{ action: 'type', text: '中文' }, { action: 'key', keys: 'Shift', hold_ms: 500 }, { action: 'wait', ms: 500 }, { action: 'drag', from: target, to: { ...target, x: 200 } }] })
  expect(output?.isError).not.toBe(true)
  expect(native).toHaveLength(0)
  expect(legacy).toEqual([{ name: 'computer_batch', args: { actions: [{ action: 'type', text: '中文' }, { action: 'hold_key', text: 'Shift', duration: 0.5 }, { action: 'wait', duration: 0.5 }, { action: 'left_click_drag', start_coordinate: [100, 50], coordinate: [200, 50] }] } }])
})

test('all compatibility source/shape checks precede any action; errors and unknown never change route', async () => {
  const { capabilities, observation, target, native, legacy } = fixture()
  const wrong = await capabilities.dispatch('computer_mouse', { action: 'drag', from: { ...target, observation_id: 'old' }, to: target })
  expect(wrong?.isError).toBe(true)
  const unsupported = await capabilities.dispatch('computer_batch', { observation_id: observation.observation_id, steps: [{ action: 'key', keys: 'a', window_id: 'w-1' }, { action: 'drag', to: target }] })
  expect(unsupported?.isError).toBe(true)
  expect(native).toHaveLength(0)
  expect(legacy).toHaveLength(0)
  const failing = createUnifiedCapabilities({ coordinator: fixture().coordinator, hasHeldInput: () => false, nativeExecutor: async input => { native.push(input); return result({}) }, legacyDispatcher: async (name, args) => { legacy.push({ name, args }); return { isError: true, content: [{ type: 'text', text: 'unconfirmed input' }] } } })
  const failure = await failing.dispatch('computer_key', { keys: 'Shift', hold_ms: 1 })
  expect(failure?.isError).toBe(true)
  expect(native).toHaveLength(0)
  expect(legacy).toHaveLength(1)
})

test('controls-only guard uses the original native snapshot, and stale guard results invalidate the host source', async () => {
  const coordinator = createUnifiedCoordinator('controls')
  coordinator.session.setTargetWindowId('w-1')
  const observation = coordinator.session.recordControls({ snapshot_id: 'snapshot-native' })
  const output = await coordinator.execute('computer_type', { text: '中文' }, async (input, binding) => {
    expect(binding).toEqual({ observation_id: observation.observation_id, snapshot_id: 'snapshot-native' })
    expect(JSON.parse(input.args![0]!)[0].args.window_id).toBe('w-1')
    return result({ results: [{ ok: false, error: { code: 'STALE_REF', message: 'focus changed', details: { kind: 'observation_stale' }, disposition: { delivery: 'not_delivered' } } }] })
  })
  expect(JSON.parse(output.content[0]!.type === 'text' ? output.content[0]!.text : '{}')).toMatchObject({ ok: false, receipts: [{ delivery: 'not_sent', error: { code: 'observation_stale' } }] })
  expect(() => coordinator.session.assertCurrentObservation(observation.observation_id)).toThrow('observation_stale')
})

test('zoom derives JPEG size and rejects malformed output without replacing its source observation', async () => {
  const { coordinator, observation } = fixture()
  let bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 7, 8, 0, 100, 0, 200, 0xff, 0xd9])
  const capabilities = createUnifiedCapabilities({ coordinator, hasHeldInput: () => false, nativeExecutor: async () => { throw Error('zoom must not use native') }, legacyDispatcher: async () => ({ content: [{ type: 'image', data: bytes.toString('base64'), mimeType: 'image/jpeg' }] }) })
  const output = await capabilities.dispatch('computer_zoom', { observation_id: observation.observation_id, region: [100, 50, 200, 100] })
  expect(JSON.parse(output!.content[0]!.type === 'text' ? output!.content[0]!.text : '{}')).toMatchObject({ ok: true, image: { width: 200, height: 100 }, to_original: { scale_x: 0.5, scale_y: 0.5 } })
  bytes = bytes.subarray(0, 15)
  expect((await capabilities.dispatch('computer_zoom', { observation_id: observation.observation_id, region: [100, 50, 200, 100] }))?.isError).toBe(true)
  expect(coordinator.session.getCurrentObservation()?.observation_id).toBe(observation.observation_id)
})
