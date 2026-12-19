import { expect, test } from 'bun:test'
import { fieldValue, locate, type Frame } from './snapshot.js'
import type { PlanObservation } from './runtime.js'

test('automation IDs cannot match a different native identifier kind', () => {
  const node = { role: 'button', native_id: { kind: 'runtime_id', value: 'shared' }, ref_id: '@s:e1' }
  const observation: PlanObservation = { windowId: 'w', observationId: 'o', focus: 'confirmed', snapshot: { window: { id: 'w' }, snapshot_id: 's', complete: true, ref_count: 1, tree: { role: 'window', name: 'App', children: [node] } } }
  const frame: Frame = { inputs: {}, outputs: {}, baselines: new Map(), plan: { inputs: {}, outputs: {}, targets: { target: { within: { role: 'window', name: 'App' }, role: 'button', automationId: 'shared' } }, entry: 'done', nodes: {} } }
  expect(locate(observation, frame, 'target').state).toBe('missing')
  node.native_id.kind = 'automation_id'
  expect(locate(observation, frame, 'target').state).toBe('found')
})

test('complete zero-reference result requires a non-root unique stable target', () => {
  const target = { role: 'text', name: 'Result', value: 'done', native_id: { kind: 'automation_id', value: 'result' } }
  const observation: PlanObservation = { windowId: 'w', observationId: 'o', focus: 'confirmed', scopeId: 'verified-scope', snapshot: { window: { id: 'w' }, snapshot_id: 's', complete: true, ref_count: 0, tree: { role: 'window', name: 'App', children: [target] } } }
  const frame: Frame = { inputs: {}, outputs: {}, baselines: new Map(), plan: { inputs: {}, outputs: {}, targets: { target: { within: { role: 'window', name: 'App' }, role: 'text', automationId: 'result' } }, entry: 'done', nodes: {} } }
  expect(fieldValue(locate(observation, frame, 'target'), 'value')).toBe('done')
  target.native_id.kind = 'runtime_id'
  expect(locate(observation, frame, 'target').state).toBe('unknown')
  ;(observation.snapshot as any).tree.children = []
  expect(locate(observation, frame, 'target').state).toBe('unknown')
})

test('reference counts and conflicting status evidence fail closed', () => {
  const item = { role: 'button', name: 'Go', ref_id: '@s:e1', enabled: true, states: ['disabled'] }
  const observation: PlanObservation = { windowId: 'w', observationId: 'o', focus: 'confirmed', snapshot: { window: { id: 'w' }, snapshot_id: 's', complete: true, ref_count: 1, tree: { role: 'window', name: 'App', children: [item] } } }
  const frame: Frame = { inputs: {}, outputs: {}, baselines: new Map(), plan: { inputs: {}, outputs: {}, targets: { target: { within: { role: 'window', name: 'App' }, role: 'button', name: 'Go' } }, entry: 'done', nodes: {} } }
  expect(fieldValue(locate(observation, frame, 'target'), 'enabled')).toBeUndefined()
  item.states = ['enabled', 'disabled']
  expect(fieldValue(locate(observation, frame, 'target'), 'enabled')).toBeUndefined()
  ;(observation.snapshot as any).ref_count = 2
  expect(locate(observation, frame, 'target').state).toBe('unknown')
})

test('sensitive and protected aliases block reading descendants', () => {
  const child = { role: 'text', name: 'Result', value: 'PRIVATE', ref_id: '@s:e1' }
  const parent: any = { role: 'pane', name: 'Area', children: [child] }
  const observation: PlanObservation = { windowId: 'w', observationId: 'o', focus: 'confirmed', snapshot: { window: { id: 'w' }, snapshot_id: 's', complete: true, ref_count: 1, tree: { role: 'window', name: 'App', children: [parent] } } }
  const frame: Frame = { inputs: {}, outputs: {}, baselines: new Map(), plan: { inputs: {}, outputs: {}, targets: { target: { within: { role: 'pane', name: 'Area' }, role: 'text', name: 'Result' } }, entry: 'done', nodes: {} } }
  for (const marker of [{ sensitive: true }, { isSensitive: true }, { is_sensitive: true }, { protected: true }, { isProtected: true }, { is_protected: true }, { secure: true }, { isSecure: true }, { is_secure: true }, { password: true }, { isPassword: true }, { is_password: true }, { states: ['sensitive-content'] }, { role: 'sensitive-pane' }]) {
    for (const key of ['sensitive','isSensitive','is_sensitive','protected','isProtected','is_protected','secure','isSecure','is_secure','password','isPassword','is_password']) delete parent[key]
    Object.assign(parent, { role: 'pane', states: [] }, marker)
    expect(fieldValue(locate(observation, frame, 'target'), 'value')).toBeUndefined()
  }
})
