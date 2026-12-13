import { expect, test } from 'bun:test'
import { createUnifiedSession } from './unifiedSession.js'
import type { NativeCapture } from './unifiedProtocol.js'

function capture(): NativeCapture {
  return {
    coordinate_space: 'screen_physical_pixels',
    bounds: { x: -1920, y: 100, width: 1920, height: 1080 },
    target: { kind: 'display', index: 1, id: 'd-secondary' },
    window: { id: 'w-42', title: 'Editor', app_name: 'Fixture', pid: 42, process_instance: '42:100', bounds: { x: -1500, y: 200, width: 800, height: 600 } },
    displays: [{ id: 'd-secondary', bounds: { x: -1920, y: 100, width: 1920, height: 1080 }, scale: 1.5, is_primary: false }],
  }
}
function session(id = 'host-session') {
  let sequence = 0
  return createUnifiedSession(id, { nextObservationId: () => `${id}-o${++sequence}` })
}

test('recording a native screenshot creates host observation and maps negative origin once without DPI', () => {
  const state = session()
  const original = capture()
  const observation = state.recordScreenshot({ width: 960, height: 540, capture: original })
  expect(observation).toMatchObject({ session_id: 'host-session', kind: 'screenshot', window: { window_id: 'w-42', pid: 42 } })
  expect(state.resolvePoint({ kind: 'point', observation_id: observation.observation_id, x: 100, y: 50 })).toEqual({ x: -1720, y: 200 })
  expect(state.getTarget()?.window_id).toBe('w-42')
  original.bounds.x = 999
  observation.image!.capture.bounds.x = 777
  expect(state.resolvePoint({ kind: 'point', observation_id: observation.observation_id, x: 100, y: 50 })).toEqual({ x: -1720, y: 200 })
})

test('new screenshot supersedes old coordinates, explicit invalidation persists, and refreshing recovers', () => {
  const state = session()
  const first = state.recordScreenshot({ width: 960, height: 540, capture: capture() })
  const second = state.recordScreenshot({ width: 960, height: 540, capture: capture() })
  expect(() => state.resolvePoint({ kind: 'point', observation_id: first.observation_id, x: 1, y: 1 })).toThrow('observation_stale')
  state.invalidateObservation('window_moved')
  expect(() => state.resolvePoint({ kind: 'point', observation_id: second.observation_id, x: 1, y: 1 })).toThrow('window_moved')
  const refreshed = state.recordScreenshot({ width: 960, height: 540, capture: capture() })
  expect(state.resolvePoint({ kind: 'point', observation_id: refreshed.observation_id, x: 1, y: 1 })).toEqual({ x: -1918, y: 102 })
})

test('controls bind both host observation and native snapshot namespace and replace screenshot provenance', () => {
  const state = session()
  const image = state.recordScreenshot({ width: 960, height: 540, capture: capture() })
  const controls = state.recordControls({ snapshot_id: 's-current', window: { window_id: 'w-42', pid: 42 } })
  expect(state.resolveRef({ kind: 'ref', observation_id: controls.observation_id, ref: '@s-current:e5' })).toBe('@s-current:e5')
  for (const ref of ['@s-old:e5', '@e5', '@s-current:e-1']) expect(() => state.resolveRef({ kind: 'ref', observation_id: controls.observation_id, ref })).toThrow()
  expect(() => state.resolvePoint({ kind: 'point', observation_id: image.observation_id, x: 1, y: 1 })).toThrow('observation_stale')
  const nextImage = state.recordScreenshot({ width: 960, height: 540, capture: capture() })
  expect(() => state.resolveRef({ kind: 'ref', observation_id: controls.observation_id, ref: '@s-current:e5' })).toThrow('observation_stale')
  expect(() => state.resolveRef({ kind: 'ref', observation_id: nextImage.observation_id, ref: '@s-current:e5' })).toThrow()
})

test('one session cannot borrow another session image, clear removes target and observation', () => {
  const first = session('one')
  const other = session('two')
  const image = first.recordScreenshot({ width: 960, height: 540, capture: capture() })
  other.recordScreenshot({ width: 960, height: 540, capture: capture() })
  expect(() => other.resolvePoint({ kind: 'point', observation_id: image.observation_id, x: 1, y: 1 })).toThrow('observation_stale')
  first.clear()
  expect(first.getCurrentObservation()).toBeUndefined()
  expect(first.getTarget()).toBeUndefined()
  expect(() => first.resolvePoint({ kind: 'point', observation_id: image.observation_id, x: 1, y: 1 })).toThrow('observation_stale')
})

test('capture context must be real metadata, never dimensions alone or screen inferred from DPI', () => {
  const state = session()
  expect(() => state.recordScreenshot({ width: 960, height: 540 } as never)).toThrow()
  expect(() => state.recordScreenshot({ width: 0, height: 540, capture: capture() })).toThrow()
  expect(() => state.recordScreenshot({ width: 960, height: 540, capture: { ...capture(), coordinate_space: 'logical_points' } } as never)).toThrow()
  const image = state.recordScreenshot({ width: 960, height: 540, capture: capture() })
  for (const x of [-1, NaN, Infinity, 960]) expect(() => state.resolvePoint({ kind: 'point', observation_id: image.observation_id, x, y: 1 })).toThrow()
})

test('plan validates current provenance for all steps before execution and does not mix screenshot bases', () => {
  const state = session()
  const image = state.recordScreenshot({ width: 960, height: 540, capture: capture() })
  const target = { kind: 'point' as const, observation_id: image.observation_id, x: 10, y: 10 }
  const input = { observation_id: image.observation_id, steps: [{ action: 'click' as const, target }, { action: 'type' as const, text: '你好' }] }
  expect(state.validatePlan(input)).toEqual(input)
  expect(() => state.validatePlan({ steps: input.steps })).toThrow()
  expect(() => state.validatePlan({ ...input, steps: [...input.steps, { action: 'click', target: { ...target, observation_id: 'other' } }] })).toThrow()
  state.recordControls({ snapshot_id: 's-new' })
  expect(() => state.validatePlan(input)).toThrow('observation_stale')
  expect(state.validatePlan({ steps: [{ action: 'key', keys: 'Enter' }] })).toEqual({ steps: [{ action: 'key', keys: 'Enter' }] })
})

test('actual legacy screenshot shares the observation without fabricating native topology or promoting dims fallback', () => {
  const state=session()
  const input={base64:'AQ==',width:960,height:540,displayWidth:1920,displayHeight:1080,originX:-1920,originY:0,displayId:1}
  const legacy=state.recordLegacyScreenshot(input)
  expect(legacy.image!.capture).toMatchObject({source:'legacy_windows',target:{kind:'legacy_display',display_id:1}})
  expect(legacy.image!.capture).not.toHaveProperty('displays')
  expect(state.resolvePoint({kind:'point',observation_id:legacy.observation_id,x:100,y:50})).toEqual({x:-1720,y:100})
  expect(()=>state.recordLegacyScreenshot({...input,base64:''})).toThrow()
  state.recordControls({snapshot_id:'s-new'})
  expect(state.getScreenshotAsset()).toBeUndefined()
})


test('native menu surfaces are retained from capture and cannot mutate through an observation projection',()=>{
 const state=session(),input=capture()
 input.surfaces=[{kind:'menu',window_id:'w-menu',bounds:{x:-1800,y:100,width:200,height:300}}]
 const observation=state.recordScreenshot({width:960,height:540,capture:input})
 expect(observation.image!.capture).toHaveProperty('surfaces.0.window_id','w-menu')
 input.surfaces[0]!.window_id='different'
 expect(state.getCurrentObservation()!.image!.capture).toHaveProperty('surfaces.0.window_id','w-menu')
})
