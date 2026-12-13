import { expect, test } from 'bun:test'
import { createUnifiedCoordinator, type NativeExecutor } from './unifiedCoordinator.js'
import type { NativeCapture, NativeObservationBinding } from './unifiedProtocol.js'

const primary = { id: 'primary', bounds: { x: 0, y: 0, width: 2560, height: 1440 }, scale: 1, is_primary: true }
const display = { id: 'right', bounds: { x: 2560, y: 0, width: 2560, height: 1440 }, scale: 1, is_primary: false }
const window = { id: 'w-1', pid: 7, process_instance: '7:1', bounds: { x: 2800, y: 200, width: 800, height: 700 } }
function fixture() {
  const calls: { command: string; args?: string[]; binding?: NativeObservationBinding }[] = []
  let targetWindow = window
  let targetDisplayId = display.id
  let failCapture = false
  let displays = [primary, display]
  const execute: NativeExecutor = async (input, binding) => {
    calls.push({ ...structuredClone(input), binding: binding && structuredClone(binding) })
    const json = (body: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(body) }] })
    if (input.command === 'list-displays') return json({ ok: true, data: displays })
    if (input.command === 'batch') return json({ ok: true, data: { results: [{ command: 'mouse-click', ok: true, data: { disposition: { delivery: 'delivered_unverified' } } }] } })
    expect(input.command).toBe('screenshot')
    if (failCapture) return { ...json({ ok: false, error: { code: 'CAPTURE_FAILED' } }), isError: true }
    const args = input.args ?? []
    const id = args.includes('--display-id') ? args[args.indexOf('--display-id') + 1] : undefined
    const index = id ? displays.findIndex(item => item.id === id) : args.includes('--screen') ? Number(args[args.indexOf('--screen') + 1]) : args.includes('--target-window-id') ? displays.findIndex(item => item.id === targetDisplayId) : 0
    const selected = displays[index]
    if (!selected) return { ...json({ ok: false, error: { code: 'INVALID_ARGS', details: { kind: 'display_not_found' }, disposition: { delivery: 'not_delivered' } } }), isError: true }
    const capture: NativeCapture = {
      coordinate_space: 'screen_physical_pixels', bounds: selected.bounds,
      target: { kind: 'display', id: selected.id, index }, displays,
      ...(input.args?.includes('--target-window-id') ? { window: targetWindow } : {}),
    }
    return json({ ok: true, data: { width: 2560, height: 1440, capture } })
  }
  return { calls, execute, moveWindowTo(id: string) { targetDisplayId = id; targetWindow = { ...window, bounds: { ...window.bounds, x: (id === primary.id ? 0 : 2560) + 240 } } }, reorder() { displays = [{ ...display, is_primary: true }, { ...primary, is_primary: false }] }, removeRight() { displays = [primary] }, fail() { failCapture = true }, recover() { failCapture = false } }
}
function structured(result: Awaited<ReturnType<NativeExecutor>>) {
  const text = result.content.find(item => item.type === 'text')
  if (text?.type !== 'text') throw Error('Missing structured fake result')
  return JSON.parse(text.text)
}

test('ordinary explicit-display screenshots keep the bound window in the same capture and point guard', async () => {
  const f = fixture(), c = createUnifiedCoordinator('display-binding')
  await c.execute('computer_observe', { kind: 'screenshot', window_id: window.id }, f.execute)
  const shot = structured(await c.execute('computer_observe', { kind: 'screenshot', display_id: display.id }, f.execute))
  expect(c.session.getTarget()?.window_id).toBe(window.id)
  expect(f.calls.at(-1)?.args).toContain('--target-window-id')
  expect(shot.observation.image.capture.window).toEqual(window)
  await c.execute('computer_click', { target: { kind: 'point', observation_id: shot.observation.observation_id, x: 300, y: 250 } }, f.execute)
  expect(f.calls.at(-1)?.binding?.capture?.window).toEqual(window)
  const entry = JSON.parse(f.calls.at(-1)!.args![0]!)[0]
  expect(entry.args.xy).toBe('2860,250')
})

test('explicit desktop display capture clears the app target even on failure and never restores old guards', async () => {
  const f = fixture(), c = createUnifiedCoordinator('desktop-display-binding')
  const old = structured(await c.execute('computer_observe', { kind: 'screenshot', window_id: window.id }, f.execute))
  f.fail()
  const failed = structured(await c.execute('computer_observe', { kind: 'screenshot', scope: 'desktop', display_id: display.id }, f.execute))
  expect(failed.ok).toBe(false)
  expect(c.session.getTarget()).toBeUndefined()
  expect(f.calls.at(-1)?.args).not.toContain('--target-window-id')
  expect(() => c.session.resolvePoint({ kind: 'point', observation_id: old.observation.observation_id, x: 1, y: 1 })).toThrow('desktop_scope_selected')
  f.recover()
  const shot = structured(await c.execute('computer_observe', { kind: 'screenshot', scope: 'desktop', display_id: display.id }, f.execute))
  expect(shot.observation.image.capture.window).toBeUndefined()
  expect(c.session.getTarget()).toBeUndefined()
})


test('explicit and implicit selected displays use stable IDs and continue on the same display after primary-first reorder', async () => {
  const f = fixture(), c = createUnifiedCoordinator('display-reorder')
  const first = structured(await c.execute('computer_observe', { kind: 'screenshot', display_id: display.id }, f.execute))
  expect(first.observation.image.capture.target.id).toBe(display.id)
  f.reorder()
  const next = structured(await c.execute('computer_observe', { kind: 'screenshot', scope: 'desktop' }, f.execute))
  expect(next.ok).toBe(true)
  expect(next.observation.image.capture.target.id).toBe(display.id)
  expect(f.calls.at(-1)?.args).toEqual(['--display-id', display.id])
  expect(f.calls.filter(call => call.command === 'list-displays')).toHaveLength(0)
})

test('a removed selected display fails without capture fallback or another display selection', async () => {
  const f = fixture(), c = createUnifiedCoordinator('display-removed')
  await c.execute('computer_observe', { kind: 'screenshot', display_id: display.id }, f.execute)
  f.removeRight()
  const result = structured(await c.execute('computer_observe', { kind: 'screenshot', scope: 'desktop' }, f.execute))
  expect(result.ok).toBe(false)
  expect(result.error.details.kind).toBe('display_not_found')
  expect(f.calls.at(-1)?.args).toEqual(['--display-id', display.id])
  expect(f.calls).toHaveLength(2)
})


test('an untargeted display selection never overrides a bound window moving between displays', async () => {
  const f = fixture(), c = createUnifiedCoordinator('target-follows-window')
  f.moveWindowTo(primary.id)
  const first = structured(await c.execute('computer_observe', { kind: 'screenshot', window_id: window.id }, f.execute))
  expect(first.observation.image.capture.target.id).toBe(primary.id)
  f.moveWindowTo(display.id)
  const next = structured(await c.execute('computer_observe', { kind: 'screenshot' }, f.execute))
  expect(next.observation.image.capture.target.id).toBe(display.id)
  expect(next.observation.image.capture.window.id).toBe(window.id)
  expect(f.calls.at(-1)?.args).toEqual(['--target-window-id', window.id])
  expect(f.calls).toHaveLength(2)
})
