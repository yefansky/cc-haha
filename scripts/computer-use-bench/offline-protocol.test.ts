import { describe, expect, test } from 'bun:test'
import { runPlan, type PlanHost, type LogicalCall } from '../../src/utils/computerUse/recipes/runtime.js'

// A synthetic receiver. The engine sees only the public snapshot and receipts.
// Its independent receiver log is inspected by the test after runPlan returns.
function fixture(mode: 'normal' | 'partial' | 'focus' | 'revoke' | 'cancel' | 'unknown' | 'focus_after_bind' | 'revoked_before_send') {
  const controller = new AbortController(), received: string[] = []
  let tick = 0, serial = 0, batches = 0, permission = true
  const names = ['A', 'B', 'C']
  const host: PlanHost = {
    windowId: 'owned-window', signal: controller.signal, now: () => tick,
    sleep: async ms => { tick += ms },
    async observe() {
      serial++
      if (mode === 'cancel' && serial === 1) controller.abort()
      if (mode === 'revoke' && serial === 1) permission = false
      const sid = `s${serial}`
      const children = names.map((name, index) => ({ role: 'button', name, ref_id: `@${sid}:e${index + 1}`, states: ['enabled'], native_id: { kind: 'test', value: name } }))
      const status = { role: 'textfield', name: 'status', value: received.join(''), native_id: { kind: 'test', value: 'status' } }
      return { kind: 'observed', observation: { observationId: `o${serial}`, windowId: 'owned-window', focus: mode === 'focus' && serial === 1 ? 'changed' : 'confirmed', snapshot: {
        window: { id: 'owned-window' }, snapshot_id: sid, ref_count: 3, complete: mode !== 'partial', tree: { role: 'window', name: 'fixture', children: [...children, status] },
      } } }
    },
    permitTarget: () => permission,
    assessTarget: async () => permission ? 'actionable' : 'unknown',
    canBatch: () => true,
    async guardedCall(call: LogicalCall) {
      batches++
      if (!permission) return { kind: 'stopped', reason: 'revoked', delivery: 'not_sent' }
      if (mode === 'focus_after_bind') return { kind: 'stopped', reason: 'focus_changed', delivery: 'not_sent' }
      if (mode === 'revoked_before_send') return { kind: 'stopped', reason: 'revoked', delivery: 'not_sent' }
      if (mode === 'unknown') { received.push('uncertain'); return { kind: 'stopped', reason: 'delivery_unknown', delivery: 'unknown' } }
      const steps = (call.args as { steps: Array<{ target: { ref: string } }> }).steps
      for (const step of steps) {
        const index = Number(step.target.ref.split(':e')[1]) - 1
        if (!Number.isInteger(index) || index < 0 || index >= names.length) return { kind: 'stopped', reason: 'bad_ref', delivery: 'not_sent' }
        received.push(names[index]!)
      }
      return { kind: 'allowed', result: { ok: true, receipts: steps.map((_, index) => ({ index, delivery: 'delivered', effect: 'not_verified' })) } }
    },
    async verifyGoal(_observation, outputs) { return outputs.result === 'ABC' && received.join('') === 'ABC' },
  }
  return { host, received, counts: () => ({ batches, observations: serial }) }
}

const statusEquals = () => ({ target: 'status', field: 'value', equals: { literal: 'ABC' } })
const target = (name: string) => ({ within: { role: 'window', name: 'fixture' }, role: 'button', name })
const recipe = () => ({
  formatVersion: 1, id: 'test.stable', revision: 1, title: 'Stable independent controls',
  appliesTo: { app: 'fixture', page: 'window' }, requires: ['controls.observe', 'controls.click', 'controls.read'],
  limits: { maxExpandedNodes: 20, maxActions: 3, totalMs: 10000 }, subplans: {},
  root: { inputs: {}, outputs: { result: 'string' }, targets: {
    a: target('A'), b: target('B'), c: target('C'),
    status: { within: { role: 'window', name: 'fixture' }, role: 'textfield', automationId: 'status' },
  }, entry: 'group', nodes: {
    group: { kind: 'independentGroup', actions: ['a','b','c'].map(name => ({ target: name, effect: statusEquals() })), verify: [statusEquals()], next: 'read' },
    read: { kind: 'read', target: 'status', field: 'value', output: 'result', next: 'finish' },
    finish: { kind: 'finish', outcome: 'success', verify: [statusEquals()] },
  } },
})

describe('runPlan against offline protocol receiver', () => {
  test('one batch reaches three independent targets and verifies separate receiver', async () => {
    const f = fixture('normal')
    const result = await runPlan(recipe() as never, {}, f.host)
    expect(result.reason).toBe('verified')
    expect(result.outcome).toBe('success')
    expect(f.received).toEqual(['A','B','C'])
    expect(f.counts().batches).toBe(1)
  })
  for (const mode of ['partial','focus','revoke','cancel'] as const) {
    test(`${mode} stops before dispatch`, async () => {
      const f = fixture(mode), result = await runPlan(recipe() as never, {}, f.host)
      expect(result.outcome).not.toBe('success')
      expect(f.counts().batches).toBe(0)
      expect(f.received).toEqual([])
    })
  }
  test('unknown delivery is not replayed', async () => {
    const f = fixture('unknown'), result = await runPlan(recipe() as never, {}, f.host)
    expect(result.outcome).not.toBe('success')
    expect(f.counts().batches).toBe(1)
    expect(f.received).toEqual(['uncertain'])
  })
  for (const mode of ['focus_after_bind','revoked_before_send'] as const) {
    test(`${mode} is stopped at the host boundary`, async () => {
      const f=fixture(mode), result=await runPlan(recipe() as never, {}, f.host)
      expect(result.outcome).not.toBe('success')
      expect(f.counts().batches).toBe(1) // guard call, not a delivered system batch
      expect(f.received).toEqual([])
    })
  }
})
