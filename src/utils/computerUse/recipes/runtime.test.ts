import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import type { Recipe } from './schema.js'
import { resumePlanFromPermit, runPlan, type ContinuationPlanHost, type PlanHost, type PlanObservation } from './runtime.js'

const condition = { target: 'button', field: 'value', equals: { literal: 'done' } } as const
function plan(): Recipe {
  return {
    formatVersion: 1, id: 'test.plan', revision: 1, title: 'test', appliesTo: { app: 'test', page: 'test' },
    requires: ['controls.observe', 'controls.read', 'controls.click'],
    limits: { maxExpandedNodes: 20, maxActions: 10, totalMs: 1000 }, subplans: {},
    root: {
      inputs: {}, outputs: {}, targets: { button: { within: { role: 'window', name: 'App' }, role: 'button', name: 'Go' } },
      entry: 'observe', nodes: {
        observe: { kind: 'observe', next: 'click' },
        click: { kind: 'click', target: 'button', effect: structuredClone(condition), next: 'done' },
        done: { kind: 'finish', outcome: 'success', verify: [structuredClone(condition)] },
      },
    },
  }
}
function fixture(options: { complete?: boolean; truncated?: boolean; duplicate?: boolean; focus?: PlanObservation['focus']; assessment?: 'actionable' | 'disabled' | 'unknown'; goal?: boolean | 'unknown'; cancelDuring?: boolean; delivery?: 'delivered' | 'unknown' } = {}) {
  const abort = new AbortController(); let current: string | undefined = 'start'; let calls = 0; let now = 0
  const button = () => ({ role: 'button', name: 'Go', value: current, ref_id: '@s1:e1', native_id: { kind: 'automation_id', value: 'go' } })
  const host: PlanHost = {
    windowId: 'w1', signal: abort.signal, now: () => now, sleep: async ms => { now += ms },
    observe: async () => ({ kind: 'observed', observation: { observationId: 'o1', windowId: 'w1', focus: options.focus ?? 'confirmed', snapshot: {
      window: { id: 'w1', title: 'App' }, snapshot_id: 's1', complete: options.complete ?? true, ref_count: 1,
      tree: { role: 'window', name: 'App', ...(options.truncated ? { subtree_truncated: true } : {}), children: options.duplicate ? [button(), button()] : [button()] },
    } } }),
    permitTarget: () => true, assessTarget: async () => options.assessment ?? 'actionable', canBatch: () => false,
    guardedCall: async () => { calls++; if (options.cancelDuring) abort.abort(); current = 'done'; return { kind: 'allowed', result: { ok: true, receipts: [{ index: 0, delivery: options.delivery ?? 'delivered', effect: 'not_verified' }] } } },
    verifyGoal: async () => options.goal ?? true,
  }
  return { host, abort, calls: () => calls, setCurrent: (value: string | undefined) => { current = value }, advance: (ms: number) => { now += ms } }
}

function groupFixture(canBatch: boolean, partial = false) {
  const abort = new AbortController(); let calls = 0
  const values: Record<string, string> = { Go: 'start', Other: 'start' }
  const identities: Record<string, string> = { Go: 'Go', Other: 'Other' }
  const nodes = () => Object.entries(values).map(([name, value], i) => ({ role: 'button', name, value, ref_id: `@s1:e${i + 1}`, native_id: { kind: 'automation_id', value: identities[name] } }))
  const host: PlanHost = {
    windowId: 'w1', signal: abort.signal, now: () => 0, sleep: async () => {},
    observe: async () => ({ kind: 'observed', observation: { observationId: 'o1', windowId: 'w1', focus: 'confirmed', snapshot: { window: { id: 'w1' }, snapshot_id: 's1', complete: true, ref_count: 2, tree: { role: 'window', name: 'App', children: nodes() } } } }),
    permitTarget: () => true, assessTarget: async () => 'actionable', canBatch: () => canBatch,
    guardedCall: async call => {
      calls++
      const steps = (call.args as { steps: Array<{ target: { ref: string } }> }).steps
      for (const [i, step] of steps.entries()) {
        if (partial && i > 0) break
        values[step.target.ref.endsWith('e1') ? 'Go' : 'Other'] = 'done'
      }
      const receipts = (partial ? steps.slice(0, 1) : steps).map((_, index) => ({ index, delivery: 'delivered' }))
      return { kind: 'allowed', result: partial ? { ok: false, receipts, native_progress: { not_started_commands: 1 } } : { ok: true, receipts } }
    },
    verifyGoal: async () => values.Go === 'done' && values.Other === 'done',
  }
  const p = plan()
  p.root.targets.other = { within: { role: 'window', name: 'App' }, role: 'button', name: 'Other' }
  const other = { target: 'other', field: 'value', equals: { literal: 'done' } } as const
  p.root.nodes.click = { kind: 'independentGroup', actions: [{ target: 'button', effect: structuredClone(condition) }, { target: 'other', effect: structuredClone(other) }], verify: [structuredClone(condition), structuredClone(other)], next: 'done' }
  p.root.nodes.done = { kind: 'finish', outcome: 'success', verify: [structuredClone(condition), structuredClone(other)] }
  return { host, p, abort, calls: () => calls, replaceOther: () => { identities.Other = 'replacement' } }
}

describe('plan engine through guarded host', () => {
  test('trusted single-use continuation resumes at confirmed exit without replaying the prefix', async () => {
    const f = fixture(); f.setCurrent('done'); let used = false
    const host: ContinuationPlanHost = { ...f.host, sharedDeadline: 1000, consumeContinuation: async token => {
      if (used || token !== 'trusted') return undefined
      used = true; return { entry: 'done', startedAt: 0, deadline: 1000 }
    } }
    const resumed = await resumePlanFromPermit(plan(), {}, host, 'trusted')
    expect(resumed.outcome).toBe('success'); expect(f.calls()).toBe(0)
    expect((await resumePlanFromPermit(plan(), {}, host, 'trusted')).reason).toBe('continuation_invalid_or_expired')
    expect((await resumePlanFromPermit(plan(), {}, host, 'forged')).reason).toBe('continuation_invalid_or_expired')
  })
  test('continuation cannot widen shared deadline or use an absent entry', async () => {
    const f = fixture()
    const host: ContinuationPlanHost = { ...f.host, sharedDeadline: 100, consumeContinuation: async () => ({ entry: 'done', startedAt: 0, deadline: 101 }) }
    expect((await resumePlanFromPermit(plan(), {}, host, 'ticket')).reason).toBe('continuation_invalid_or_expired')
    host.consumeContinuation = async () => ({ entry: 'nonexistent', startedAt: 0, deadline: 100 })
    expect((await resumePlanFromPermit(plan(), {}, host, 'ticket')).reason).toBe('continuation_invalid_or_expired')
    expect(f.calls()).toBe(0)
  })
  test('continuation rejects a suffix that depends on output assigned in the prefix', async () => {
    const p = plan()
    p.root.outputs = { saved: 'string' }
    p.root.nodes.observe = { kind: 'observe', next: 'read' }
    p.root.nodes.read = { kind: 'read', target: 'button', field: 'value', output: 'saved', next: 'click' }
    const f = fixture()
    const host: ContinuationPlanHost = { ...f.host, sharedDeadline: 1000, consumeContinuation: async () => ({ entry: 'click', startedAt: 0, deadline: 1000 }) }
    expect((await resumePlanFromPermit(p, {}, host, 'ticket')).reason).toBe('continuation_requires_prefix_state')
    expect(f.calls()).toBe(0)
  })
  test('continuation cannot invent a changed-since baseline from the prefix', async () => {
    const p = plan()
    p.requires.push('condition.wait')
    p.root.nodes.click = { kind: 'click', target: 'button', effect: structuredClone(condition), next: 'wait' }
    p.root.nodes.wait = { kind: 'wait', all: [{ target: 'button', field: 'value', changedSince: 'click' }], timeoutMs: 100, onReady: 'done', onTimeout: 'pause', onUnknown: 'pause' }
    p.root.nodes.pause = { kind: 'finish', outcome: 'pause', verify: [] }
    const f = fixture()
    const host: ContinuationPlanHost = { ...f.host, sharedDeadline: 1000, consumeContinuation: async () => ({ entry: 'wait', startedAt: 0, deadline: 1000 }) }
    expect((await resumePlanFromPermit(p, {}, host, 'ticket')).reason).toBe('continuation_requires_prefix_state')
    expect(f.calls()).toBe(0)
  })
  test('one permitted action and independent goal confirmation', async () => {
    const f = fixture(); const result = await runPlan(plan(), {}, f.host)
    expect(result.outcome).toBe('success'); expect(f.calls()).toBe(1); expect(result.receipts[0]?.effect).toBe('verified')
    expect(result.metrics.observations).toBe(2)
  })
  test('zero-reference targets cannot dispatch and conflicting state cannot drive a branch', async () => {
    const zero = fixture(); const observe = zero.host.observe
    zero.host.observe = async signal => {
      const result = await observe(signal)
      if (result.kind === 'observed') { const snap = result.observation.snapshot as any; snap.ref_count = 0; delete snap.tree.children[0].ref_id }
      return result
    }
    expect((await runPlan(plan(), {}, zero.host)).reason).toBe('ref_unavailable')
    expect(zero.calls()).toBe(0)
    const conflict = fixture(); const original = conflict.host.observe
    conflict.host.observe = async signal => {
      const result = await original(signal)
      if (result.kind === 'observed') { const item = (result.observation.snapshot as any).tree.children[0]; item.enabled = true; item.states = ['disabled'] }
      return result
    }
    const p = plan()
    p.root.nodes.observe = { kind: 'branch', condition: { target: 'button', field: 'enabled', equals: { literal: true } }, whenTrue: 'click', whenFalse: 'pause', whenUnknown: 'pause' }
    p.root.nodes.pause = { kind: 'finish', outcome: 'pause', verify: [] }
    await runPlan(p, {}, conflict.host)
    expect(conflict.calls()).toBe(0)
  })
  test('incomplete, truncated, ambiguous, focus unknown and enabled unknown never dispatch', async () => {
    for (const options of [{ complete: false }, { truncated: true }, { duplicate: true }, { focus: 'unknown' as const }, { focus: 'changed' as const }, { assessment: 'unknown' as const }]) {
      const f = fixture(options); const result = await runPlan(plan(), {}, f.host)
      expect(result.outcome).toBe('pause'); expect(f.calls()).toBe(0)
    }
  })
  test('protected elements, protected ancestors and repeated refs cannot be read or clicked', async () => {
    for (const mode of ['secure', 'ancestor', 'password', 'duplicateRef']) {
      const f = fixture(); const observe = f.host.observe
      f.host.observe = async signal => {
        const result = await observe(signal)
        if (result.kind === 'observed') {
          const tree = (result.observation.snapshot as any).tree
          tree.children[0].value = 'sensitive-test-marker'
          if (mode === 'secure') tree.children[0].states = ['secure']
          if (mode === 'ancestor') tree.states = ['protected']
          if (mode === 'password') tree.children[0].isPassword = true
          if (mode === 'duplicateRef') tree.children.push({ role: 'text', name: 'Other', ref_id: '@s1:e1' })
        }
        return result
      }
      const result = await runPlan(plan(), {}, f.host)
      expect(result.outcome).toBe('pause'); expect(f.calls()).toBe(0)
      expect(JSON.stringify(result)).not.toContain('sensitive-test-marker')
    }
  })
  test('protected values cannot drive a branch or be returned through read', async () => {
    const secure = fixture(); const original = secure.host.observe
    secure.host.observe = async signal => {
      const result = await original(signal)
      if (result.kind === 'observed') { const node = (result.observation.snapshot as any).tree.children[0]; node.states = ['secure']; node.value = 'protected-marker' }
      return result
    }
    const p = plan(); p.root.outputs = { secret: 'string' }
    p.root.nodes.observe = { kind: 'observe', next: 'read' }
    p.root.nodes.read = { kind: 'read', target: 'button', field: 'value', output: 'secret', next: 'done' }
    delete p.root.nodes.click
    const result = await runPlan(p, {}, secure.host)
    expect(result.reason).toBe('read_unknown_or_type'); expect(result.outputs).toEqual({}); expect(secure.calls()).toBe(0)
    expect(JSON.stringify(result)).not.toContain('protected-marker')
  })
  test('cancel, unknown delivery and independent goal failure do not replay', async () => {
    const before = fixture(); before.abort.abort()
    expect((await runPlan(plan(), {}, before.host)).reason).toBe('cancelled'); expect(before.calls()).toBe(0)
    const during = fixture({ cancelDuring: true }); expect((await runPlan(plan(), {}, during.host)).reason).toBe('cancelled'); expect(during.calls()).toBe(1)
    const unknown = fixture({ delivery: 'unknown' }); expect((await runPlan(plan(), {}, unknown.host)).reason).toBe('delivery_unconfirmed'); expect(unknown.calls()).toBe(1)
    const goal = fixture({ goal: false }); expect((await runPlan(plan(), {}, goal.host)).reason).toBe('caller_goal_unverified'); expect(goal.calls()).toBe(1)
  })
  test('a refused target, denied host call and missing per-step receipt stop', async () => {
    const denied = fixture(); denied.host.permitTarget = () => false
    expect((await runPlan(plan(), {}, denied.host)).reason).toBe('target_not_permitted'); expect(denied.calls()).toBe(0)
    const hostDeny = fixture(); hostDeny.host.guardedCall = async () => ({ kind: 'stopped', reason: 'denied', delivery: 'not_sent' })
    const result = await runPlan(plan(), {}, hostDeny.host); expect(result.reason).toBe('denied'); expect(result.receipts[0]?.delivery).toBe('not_sent')
    const missing = fixture(); missing.host.guardedCall = async () => ({ kind: 'allowed', result: { ok: true, receipts: [] } })
    expect((await runPlan(plan(), {}, missing.host)).reason).toBe('delivery_unconfirmed')
  })
  test('effect can wait within budget; timeout never replays the click', async () => {
    const p = plan()
    p.requires.push('condition.wait')
    p.root.nodes.click = { kind: 'click', target: 'button', effect: structuredClone(condition), next: 'wait' }
    p.root.nodes.wait = { kind: 'wait', all: [structuredClone(condition)], timeoutMs: 300, onReady: 'done', onTimeout: 'timeout', onUnknown: 'timeout' }
    p.root.nodes.timeout = { kind: 'finish', outcome: 'pause', verify: [], reason: 'wait_timeout' }
    const ready = fixture(); let calls = 0
    ready.host.guardedCall = async () => { calls++; ready.setCurrent('busy'); return { kind: 'allowed', result: { ok: true, receipts: [{ index: 0, delivery: 'delivered' }] } } }
    const sleep = ready.host.sleep; ready.host.sleep = async (ms, signal) => { await sleep(ms, signal); ready.setCurrent('done') }
    const success = await runPlan(p, {}, ready.host)
    expect(success.outcome).toBe('success'); expect(calls).toBe(1); expect(success.metrics.waits).toBe(1)
    const slow = fixture(); let slowCalls = 0
    slow.host.guardedCall = async () => { slowCalls++; slow.setCurrent('busy'); return { kind: 'allowed', result: { ok: true, receipts: [{ index: 0, delivery: 'delivered' }] } } }
    const timeout = await runPlan(p, {}, slow.host)
    expect(timeout.reason).toBe('wait_timeout'); expect(slowCalls).toBe(1); expect(timeout.receipts[0]?.effect).toBe('not_verified')
  })
  test('earliest time forces a fresh check; false timeout and unknown use different exits', async () => {
    const p = plan(); p.requires.push('condition.wait')
    p.root.nodes.click = { kind: 'click', target: 'button', effect: structuredClone(condition), next: 'wait' }
    p.root.nodes.wait = { kind: 'wait', all: [structuredClone(condition)], timeoutMs: 300, earliest: { from: 'wait_start', delayMs: 100 }, onReady: 'done', onTimeout: 'timeout', onUnknown: 'unknown' }
    p.root.nodes.timeout = { kind: 'finish', outcome: 'pause', verify: [], reason: 'known_timeout' }
    p.root.nodes.unknown = { kind: 'finish', outcome: 'pause', verify: [], reason: 'evidence_unknown' }
    const ready = fixture(); ready.host.guardedCall = async () => { ready.setCurrent('busy'); return { kind: 'allowed', result: { ok: true, receipts: [{ index: 0, delivery: 'delivered' }] } } }
    const sleep = ready.host.sleep; ready.host.sleep = async (ms, signal) => { await sleep(ms, signal); ready.setCurrent('done') }
    const success = await runPlan(p, {}, ready.host)
    expect(success.outcome).toBe('success'); expect(success.metrics.observations).toBe(3)
    expect(success.trace.some(event => event.event === 'ready' && event.elapsedMs >= 100)).toBe(true)
    const no = fixture(); no.host.guardedCall = async () => { no.setCurrent('busy'); return { kind: 'allowed', result: { ok: true, receipts: [{ index: 0, delivery: 'delivered' }] } } }
    expect((await runPlan(p, {}, no.host)).reason).toBe('known_timeout')
    const missing = fixture(); missing.host.guardedCall = async () => { missing.setCurrent(undefined); return { kind: 'allowed', result: { ok: true, receipts: [{ index: 0, delivery: 'delivered' }] } } }
    expect((await runPlan(p, {}, missing.host)).reason).toBe('evidence_unknown')
  })
  test('plan-start earliest time never dispatches early and cancellation stops the wait', async () => {
    const p = plan(); p.requires.push('condition.wait')
    p.root.nodes.observe = { kind: 'observe', next: 'wait' }
    p.root.nodes.wait = { kind: 'wait', all: [{ target: 'button', field: 'value', equals: { literal: 'start' } }], timeoutMs: 300, earliest: { from: 'plan_start', delayMs: 100 }, onReady: 'click', onTimeout: 'pause', onUnknown: 'pause' }
    p.root.nodes.pause = { kind: 'finish', outcome: 'pause', verify: [], reason: 'wait_timeout' }
    const f = fixture(); const dispatch = f.host.guardedCall; let sentAt = -1
    f.host.guardedCall = async call => { sentAt = f.host.now(); return await dispatch(call) }
    const result = await runPlan(p, {}, f.host)
    expect(result.outcome).toBe('success'); expect(sentAt).toBeGreaterThanOrEqual(100)
    const cancelled = fixture(); cancelled.host.sleep = async () => { cancelled.abort.abort() }
    const stopped = await runPlan(p, {}, cancelled.host)
    expect(stopped.reason).toBe('cancelled'); expect(cancelled.calls()).toBe(0)
  })
  test('early wakeups, stalled clock and earliest beyond the wait cannot dispatch', async () => {
    const p = plan(); p.requires.push('condition.wait')
    p.root.nodes.observe = { kind: 'observe', next: 'wait' }
    p.root.nodes.wait = { kind: 'wait', all: [{ target: 'button', field: 'value', equals: { literal: 'start' } }], timeoutMs: 200, earliest: { from: 'plan_start', delayMs: 100 }, onReady: 'click', onTimeout: 'pause', onUnknown: 'pause' }
    p.root.nodes.pause = { kind: 'finish', outcome: 'pause', verify: [], reason: 'unresolved_time' }
    const stalled = fixture(); stalled.host.sleep = async () => {}
    const first = await runPlan(p, {}, stalled.host)
    expect(first.outcome).toBe('pause'); expect(stalled.calls()).toBe(0)
    p.root.nodes.wait = { ...p.root.nodes.wait, earliest: { from: 'plan_start', delayMs: 400 } }
    const late = fixture(); const second = await runPlan(p, {}, late.host)
    expect(second.outcome).toBe('pause'); expect(late.calls()).toBe(0)
  })
  test('unknown condition cannot fall through into a click', async () => {
    const p = plan()
    p.root.nodes.observe = { kind: 'observe', next: 'branch' }
    p.root.nodes.branch = { kind: 'branch', condition: { target: 'button', field: 'selected', equals: { literal: true } }, whenTrue: 'click', whenFalse: 'click', whenUnknown: 'click' }
    const f = fixture(); const result = await runPlan(p, {}, f.host)
    expect(result.reason).toBe('prior_condition_unknown'); expect(f.calls()).toBe(0)
  })
  test('duplicate live refs across two logical target IDs are rejected before any call', async () => {
    const p = plan(); p.root.targets.other = structuredClone(p.root.targets.button!)
    p.root.nodes.click = { kind: 'independentGroup', actions: [{ target: 'button', effect: structuredClone(condition) }, { target: 'other', effect: structuredClone(condition) }], verify: [structuredClone(condition)], next: 'done' }
    const f = fixture(); const result = await runPlan(p, {}, f.host)
    expect(result.reason).toBe('duplicate_target_ref'); expect(f.calls()).toBe(0)
  })
  test('a thrown or cancelled in-flight host call is unknown and never retried', async () => {
    const f = fixture(); let calls = 0
    f.host.guardedCall = async () => { calls++; throw new Error('lost reply after send') }
    const result = await runPlan(plan(), {}, f.host)
    expect(result.reason).toBe('host_error'); expect(result.receipts[0]?.delivery).toBe('unknown'); expect(calls).toBe(1)
    const late = fixture(); let lateCalls = 0
    late.host.guardedCall = async () => { lateCalls++; late.abort.abort(); await new Promise(resolve => setTimeout(resolve, 5)); return { kind: 'allowed', result: { ok: true, receipts: [{ index: 0, delivery: 'delivered' }] } } }
    const cancelled = await runPlan(plan(), {}, late.host)
    expect(cancelled.reason).toBe('cancelled'); expect(cancelled.receipts[0]?.delivery).toBe('unknown'); expect(lateCalls).toBe(1)
  })
  test('the host gets an aborted per-call signal and suppresses a delayed send', async () => {
    const f = fixture(); let sent = 0
    f.host.guardedCall = async call => {
      f.abort.abort()
      await new Promise(resolve => setTimeout(resolve, 5))
      if (!call.signal.aborted) sent++
      return { kind: 'stopped', reason: 'cancelled', delivery: 'not_sent' }
    }
    const result = await runPlan(plan(), {}, f.host)
    expect(result.reason).toBe('cancelled'); expect(result.receipts[0]?.delivery).toBe('unknown')
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(sent).toBe(0)
  })
  test('group batches only with host proof, otherwise rebinds and splits', async () => {
    const batch = groupFixture(true); const combined = await runPlan(batch.p, {}, batch.host)
    expect(combined.outcome).toBe('success'); expect(batch.calls()).toBe(1); expect(combined.metrics.actions).toBe(2)
    const split = groupFixture(false); const separate = await runPlan(split.p, {}, split.host)
    expect(separate.outcome).toBe('success'); expect(split.calls()).toBe(2)
    expect(separate.receipts.map(receipt => receipt.actionIndex)).toEqual([0, 1])
  })
  test('split group rejects a rebound target with changed identity', async () => {
    const f = groupFixture(false); const dispatch = f.host.guardedCall
    f.host.guardedCall = async call => { const result = await dispatch(call); f.replaceOther(); return result }
    const result = await runPlan(f.p, {}, f.host)
    expect(result.reason).toBe('target_identity_changed'); expect(f.calls()).toBe(1)
    expect(result.receipts).toHaveLength(1); expect(result.receipts[0]?.delivery).toBe('delivered')
  })
  test('unknown parent cannot be cleared by a child and child outputs do not leak on failure', async () => {
    const p = plan()
    p.subplans.child = {
      inputs: {}, outputs: { childValue: 'string' }, targets: structuredClone(p.root.targets), entry: 'read',
      nodes: {
        read: { kind: 'read', target: 'button', field: 'value', output: 'childValue', next: 'done' },
        done: { kind: 'finish', outcome: 'success', verify: [{ target: 'button', field: 'exists', equals: { literal: true } }] },
      },
    }
    p.root.outputs = { parentValue: 'string' }
    p.root.nodes.observe = { kind: 'observe', next: 'branch' }
    p.root.nodes.branch = { kind: 'branch', condition: { target: 'button', field: 'selected', equals: { literal: true } }, whenTrue: 'child', whenFalse: 'child', whenUnknown: 'child' }
    p.root.nodes.child = { kind: 'call', plan: 'child', args: {}, outputs: { childValue: 'parentValue' }, next: 'click' }
    const f = fixture(); const unknown = await runPlan(p, {}, f.host)
    expect(unknown.reason).toBe('prior_condition_unknown'); expect(f.calls()).toBe(0); expect(unknown.outputs).toEqual({})
    p.root.nodes.observe = { kind: 'observe', next: 'child' }
    delete p.root.nodes.branch
    p.root.nodes.child = { kind: 'call', plan: 'child', args: {}, outputs: { childValue: 'parentValue' }, next: 'pause' }
    delete p.root.nodes.click; delete p.root.nodes.done
    p.root.nodes.pause = { kind: 'finish', outcome: 'pause', verify: [], reason: 'wait_unknown' }
    const stopped = await runPlan(p, {}, fixture().host)
    expect(stopped.outcome).toBe('pause'); expect(stopped.outputs).toEqual({})
  })
  test('an observation returned after a wait deadline is not used', async () => {
    const p = plan(); p.requires.push('condition.wait')
    p.root.nodes.click = { kind: 'click', target: 'button', effect: structuredClone(condition), next: 'wait' }
    p.root.nodes.wait = { kind: 'wait', all: [structuredClone(condition)], timeoutMs: 200, onReady: 'done', onTimeout: 'pause', onUnknown: 'pause' }
    p.root.nodes.pause = { kind: 'finish', outcome: 'pause', verify: [], reason: 'wait_unknown' }
    const f = fixture(); f.host.guardedCall = async () => { f.setCurrent('busy'); return { kind: 'allowed', result: { ok: true, receipts: [{ index: 0, delivery: 'delivered' }] } } }
    const observe = f.host.observe; let count = 0
    f.host.observe = async signal => { count++; if (count === 3) { f.advance(300); f.setCurrent('done') }; return await observe(signal) }
    const result = await runPlan(p, {}, f.host)
    expect(result.reason).toBe('wait_unknown'); expect(result.outcome).toBe('pause'); expect(result.receipts[0]?.effect).toBe('not_verified')
  })
  test('changed evidence survives a redraw in the same independently proven scope, not an object switch', async () => {
    const p = plan()
    const changed = { target: 'button', field: 'value', changedSince: 'click' } as const
    p.root.nodes.click = { kind: 'click', target: 'button', effect: structuredClone(changed), next: 'done' }
    p.root.nodes.done = { kind: 'finish', outcome: 'success', verify: [structuredClone(changed), structuredClone(condition)] }
    for (const switched of [false, true]) {
      const f = fixture(); const observe = f.host.observe; let reads = 0
      f.host.observe = async signal => {
        const result = await observe(signal); reads++
        if (result.kind === 'observed') {
          result.observation.scopeId = switched && reads > 1 ? 'object-B' : 'object-A'
          if (reads > 1) {
            const snap = result.observation.snapshot as any
            snap.snapshot_id = 's2'; snap.tree.children[0].ref_id = '@s2:e1'
          }
        }
        return result
      }
      const result = await runPlan(p, {}, f.host)
      expect(result.outcome).toBe(switched ? 'pause' : 'success')
      if (switched) expect(result.reason).toBe('effect_unverified')
      expect(f.calls()).toBe(1)
    }
    const noScope = fixture(); const missing = await runPlan(p, {}, noScope.host)
    expect(missing.reason).toBe('baseline_unknown'); expect(noScope.calls()).toBe(0)
  })
  test('partial batch reports delivered prefix and explicitly not-started tail', async () => {
    const f = groupFixture(true, true); const result = await runPlan(f.p, {}, f.host)
    expect(result.outcome).toBe('pause'); expect(f.calls()).toBe(1)
    expect(result.receipts.map(receipt => receipt.delivery)).toEqual(['delivered', 'not_sent'])
  })
  test('cancellation preserves timely delivery evidence without accepting late evidence', async () => {
    const f = groupFixture(true, false); let lateReport: ((value: unknown) => void) | undefined
    f.host.guardedCall = async call => {
      lateReport = call.reportDelivery
      call.reportDelivery?.({ receipts: [{ index: 0, delivery: 'delivered' }], native_progress: { not_started_commands: 1 } })
      f.abort.abort()
      await new Promise(resolve => setTimeout(resolve, 5))
      return { kind: 'allowed', result: {} }
    }
    const result = await runPlan(f.p, {}, f.host)
    expect(result.reason).toBe('cancelled')
    expect(result.receipts.map(receipt => receipt.delivery)).toEqual(['delivered', 'not_sent'])
    expect(result.receipts[0]?.effect).toBe('not_verified')
    lateReport?.({ receipts: [{ index: 0, delivery: 'not_sent' }] })
    expect(result.receipts.map(receipt => receipt.delivery)).toEqual(['delivered', 'not_sent'])
  })
  test('reports safe native error category and incomplete post verification with receipts', async () => {
    const f = groupFixture(true, false)
    f.host.guardedCall = async () => ({ kind: 'allowed', result: { ok: false, error: { code: 'NATIVE_TIMEOUT', message: 'private details' }, post_verification: 'post_dispatch_state_unknown', receipts: [{ index: 0, delivery: 'delivered' }, { index: 1, delivery: 'unknown' }] } })
    const result = await runPlan(f.p, {}, f.host)
    expect(result.deliveryErrorCode).toBe('NATIVE_TIMEOUT')
    expect(result.postVerification).toBe('post_dispatch_state_unknown')
    expect(result.receipts.map(receipt => receipt.delivery)).toEqual(['delivered', 'unknown'])
    expect(JSON.stringify(result)).not.toContain('private details')
  })
  test('late observation and goal verification are discarded on cancel', async () => {
    const observation = fixture(); let resolveObservation!: (value: Awaited<ReturnType<PlanHost['observe']>>) => void
    observation.host.observe = () => new Promise(resolve => { resolveObservation = resolve })
    const running = runPlan(plan(), {}, observation.host)
    await Promise.resolve(); await Promise.resolve(); observation.abort.abort()
    const result = await running
    expect(result.reason).toBe('cancelled'); expect(observation.calls()).toBe(0)
    resolveObservation({ kind: 'stopped', reason: 'late' }); await Promise.resolve()
    expect(result.reason).toBe('cancelled')
    const goal = fixture(); goal.host.verifyGoal = async () => { goal.abort.abort(); return true }
    const cancelled = await runPlan(plan(), {}, goal.host)
    expect(cancelled.outcome).toBe('pause'); expect(cancelled.reason).toBe('cancelled'); expect(goal.calls()).toBe(1)
  })
  test('one generic plan binds two canvas and scale combinations', async () => {
    const source = JSON.parse(readFileSync(new URL('./examples/preview-size.v1.json', import.meta.url), 'utf8')) as Recipe
    for (const [canvas, scale, expectedSize] of [['画板 A', '2 倍', '2400 × 1600'], ['画板 B', '3 倍', '2700 × 1800']]) {
      const root: any = { role: 'window', name: '绘图窗口', children: [] }
      const byId: Record<string, any> = {}
      const byRef: Record<string, string> = {}
      const parents = new Map<string, any>([['window:绘图窗口', root]])
      let sequence = 0
      for (const [id, locator] of Object.entries(source.root.targets)) {
        const parentName = typeof locator.within.name === 'string' ? locator.within.name : ''
        const parentKey = `${locator.within.role}:${parentName}`
        let parent = parents.get(parentKey)
        if (!parent) { parent = { role: locator.within.role, name: parentName, children: [] }; parents.set(parentKey, parent); root.children.push(parent) }
        const name = typeof locator.name === 'string' ? locator.name : locator.name?.input === 'scale' ? scale : undefined
        let node = parent.children.find((value: any) => value.role === locator.role && value.name === name)
        if (!node) { node = { role: locator.role, name, children: [] }; parent.children.push(node) }
        const ref = `@s1:e${++sequence}`
        Object.assign(node, { ref_id: ref, native_id: { kind: 'test', value: id } })
        parents.set(`${locator.role}:${name}`, node); byId[id] = node; byRef[ref] = id
      }
      Object.assign(byId.currentCanvas, { value: canvas }); Object.assign(byId.infoCanvas, { value: canvas })
      Object.assign(byId.scaleValue, { value: '1 倍' }); Object.assign(byId.infoScale, { value: scale })
      Object.assign(byId.infoFormat, { value: 'PNG' }); Object.assign(byId.infoSize, { value: expectedSize })
      Object.assign(byId.previewStatus, { value: '旧预览' })
      const abort = new AbortController(); const sent: string[] = []; let tick = 0
      const host: PlanHost = {
        windowId: 'w1', signal: abort.signal, now: () => tick, sleep: async ms => { tick += ms },
        observe: async () => ({ kind: 'observed', observation: { observationId: 'o1', windowId: 'w1', focus: 'confirmed', scopeId: `synthetic:${canvas}`, snapshot: { window: { id: 'w1' }, snapshot_id: 's1', complete: true, ref_count: sequence, tree: structuredClone(root) } } }),
        permitTarget: () => true, assessTarget: async () => 'actionable', canBatch: () => false,
        guardedCall: async call => {
          const steps = (call.args as { steps: Array<{ target: { ref: string } }> }).steps
          for (const step of steps) {
            const id = byRef[step.target.ref]!; sent.push(id)
            if (id === 'scaleOption') byId.scaleValue.value = scale
            if (id === 'preview') byId.previewStatus.value = '本次预览就绪'
          }
          return { kind: 'allowed', result: { ok: true, receipts: steps.map((_, index) => ({ index, delivery: 'delivered' })) } }
        },
        verifyGoal: async (_observation, outputs) => sent.includes('preview') && sent.includes('info') && outputs.canvas === canvas && outputs.scale === scale && outputs.size === expectedSize,
      }
      const result = await runPlan(source, { canvas, scale }, host)
      expect(result.outcome).toBe('success')
      expect(result.outputs).toEqual({ canvas, format: 'PNG', scale, size: expectedSize })
      expect(sent).toContain('scaleOption')
    }
  })
})
