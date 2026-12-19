import { describe, expect, test } from 'bun:test'
import { createPlanHost } from './planHost.js'
import { runPlanInputSchema } from './planTool.js'

const parent = { role: 'group', name: '输出设置' }
const button = { role: 'button', name: '2 倍' }
const scope = { within: parent, target: button }
const request = () => runPlanInputSchema.parse(JSON.parse(JSON.stringify({
  window_id: 'w-1', recipe: {}, inputs: {}, allowed_targets: [scope], batch_groups: [],
  allowed_outputs: [{ id: 'size', within: parent, target: { role: 'text', name: '尺寸' }, field: 'value' }],
  goals: [{ within: parent, target: { role: 'text', name: '尺寸' }, field: 'value', output: 'size' }],
})))
function fixture() {
  const signal = new AbortController(), calls: string[] = [], denies = new Set<string>()
  let focused = 'w-99', current = true, secure = false
  const snapshot = () => ({ snapshot_id: 's1', window: { id: 'w-1' }, complete: true, ref_count: 2,
    tree: { role: 'window', children: [
      { role: 'group', name: '画布缩放', children: [{ role: 'button', name: '2 倍', ref_id: '@s1:e9', available_actions: ['Click'] }] },
      { ...parent, children: [{ ...button, ref_id: '@s1:e1', available_actions: ['Click'] }, { role: 'text', name: '尺寸', value: '2400 × 1600', ...(secure ? { states: ['secure'] } : {}) }] },
    ] },
  })
  const host = createPlanHost(request(), {
    windowId: 'w-1', signal: signal.signal, isCurrent: () => current,
    now: () => 0, sleep: async () => {},
    authorize: async name => { calls.push(`auth:${name}`); return !denies.has(name) },
    execute: async (name, args) => {
      calls.push(`exec:${name}`)
      if (name === 'computer_observe' && args.kind === 'windows') return { ok: true, windows: [{ id: focused, is_focused: true }] }
      if (name === 'computer_observe') return { ok: true, observation: { observation_id: 'o1' }, snapshot: snapshot() }
      if (name === 'desktop') return { ok: true, data: { ref: '@s1:e1', property: 'enabled', applicable: true, result: true } }
      return { ok: true, receipts: [{ delivery: 'delivered' }] }
    },
  })
  return { host, calls, denies, signal, setFocus: (value: string) => { focused = value }, setCurrent: (value: boolean) => { current = value }, setSecure: () => { secure = true } }
}
const bound = { id: 'target', role: 'button', name: '2 倍', ref: '@s1:e1', observationId: 'o1' }
const call = { name: 'computer_batch' as const, args: { observation_id: 'o1', steps: [{ action: 'click', target: { kind: 'ref', observation_id: 'o1', ref: '@s1:e1' } }] }, nodeIds: ['n1'], signal: new AbortController().signal, deadline: 1000 }

describe('scoped plan host', () => {
  test('binds actual parent and uses both observation and desktop permission for live enabled', async () => {
    const f = fixture(); expect((await f.host.observe(f.signal.signal)).kind).toBe('observed')
    expect(f.host.permitTarget(bound)).toBe(true)
    expect(f.host.permitTarget({ ...bound, ref: '@s1:e9' })).toBe(false)
    expect(await f.host.assessTarget(bound, f.signal.signal)).toBe('actionable')
    expect(f.calls).toContain('auth:computer_observe'); expect(f.calls).toContain('auth:desktop')
  })
  test('checks conceptual click and batch independently before executing', async () => {
    const f = fixture(); await f.host.observe(f.signal.signal); f.denies.add('computer_click')
    expect((await f.host.guardedCall(call)).kind).toBe('stopped')
    expect(f.calls).not.toContain('exec:computer_batch')
  })
  test('stops when focus changes or authorization is revoked', async () => {
    const f = fixture(); await f.host.observe(f.signal.signal); f.setFocus('w-100')
    expect((await f.host.guardedCall(call)).kind).toBe('stopped'); expect(f.calls).not.toContain('exec:computer_batch')
    const g = fixture(); await g.host.observe(g.signal.signal); g.setCurrent(false)
    expect((await g.host.guardedCall(call)).kind).toBe('stopped'); expect(g.calls).not.toContain('exec:computer_batch')
  })
  test('checks fresh authorized outputs and refuses secure content', async () => {
    const f = fixture(); const observed = await f.host.observe(f.signal.signal); if (observed.kind !== 'observed') throw new Error('fixture')
    expect(await f.host.verifyGoal(observed.observation, { size: '2400 × 1600' }, f.signal.signal)).toBe(true)
    expect(await f.host.verifyGoal(observed.observation, { size: 'wrong' }, f.signal.signal)).toBe('unknown')
    f.setSecure(); const secure = await f.host.observe(f.signal.signal); if (secure.kind !== 'observed') throw new Error('fixture')
    expect(await f.host.verifyGoal(secure.observation, { size: '2400 × 1600' }, f.signal.signal)).toBe('unknown')
  })
  test('rejects same-ID substituted or stale observations for scopes and goals', async () => {
    const f = fixture(), first = await f.host.observe(f.signal.signal); if (first.kind !== 'observed') throw new Error('fixture')
    const forged = { ...first.observation, snapshot: structuredClone(first.observation.snapshot) }
    expect(f.host.readScope(forged, { within: parent, target: { role: 'text', name: '尺寸' } }, 'value')).toBeUndefined()
    expect(await f.host.verifyGoal(forged, { size: '2400 × 1600' }, f.signal.signal)).toBe('unknown')
    const next = await f.host.observe(f.signal.signal); if (next.kind !== 'observed') throw new Error('fixture')
    expect(next.observation.observationId).toBe(first.observation.observationId)
    expect(await f.host.verifyGoal(first.observation, { size: '2400 × 1600' }, f.signal.signal)).toBe('unknown')
    expect(await f.host.verifyGoal(next.observation, { size: '2400 × 1600' }, f.signal.signal)).toBe(true)
  })
  test('never accepts undeclared outputs or unsafe keys', () => {
    expect(runPlanInputSchema.safeParse({ ...request(), inputs: JSON.parse('{"__proto__":"x"}') }).success).toBe(false)
    expect(runPlanInputSchema.safeParse({ ...request(), goals: [{ ...scope, field: 'value', output: 'not-permitted' }] }).success).toBe(false)
  })
  test('explicit caller group performs one batch of three and checks each result', async () => {
    const within = { role: 'group', name: '标记区' }
    const scopes = ['A', 'B', 'C'].map(name => ({ within, target: { role: 'button', name } }))
    const input = runPlanInputSchema.parse(JSON.parse(JSON.stringify({ window_id: 'w-1', recipe: {}, inputs: {}, allowed_targets: scopes, allowed_outputs: [], goals: [{ ...scopes[0], field: 'value', equals: true }], batch_groups: [{ targets: scopes, effects: scopes.map(scope => ({ ...scope, field: 'value', equals: true })), stable_layout: true, allow_inflight: true }] })))
    const signal = new AbortController().signal, sent: unknown[] = []; let done = false, navigation = false
    const host = createPlanHost(input, { windowId: 'w-1', signal, now: () => 1, sleep: async () => {}, isCurrent: () => true, authorize: async () => true,
      execute: async (name, args) => {
        if (name === 'computer_observe' && args.kind === 'windows') return { ok: true, windows: [{ id: 'w-99', is_focused: true }] }
        if (name === 'computer_observe') return { ok: true, observation: { observation_id: 'o1' }, snapshot: { snapshot_id: 's1', window: { id: 'w-1' }, complete: true, ref_count: 3, tree: { role: 'window', children: [{ ...within, children: scopes.map((scope, i) => ({ ...scope.target, ref_id: `@s1:e${i + 1}`, value: done, available_actions: navigation && i === 0 ? ['Click', 'Expand'] : ['Click'] })) }] } } }
        if (name === 'computer_batch') { sent.push(args); done = true; return { ok: true, receipts: scopes.map(() => ({ delivery: 'delivered' })) } }
        return { ok: false }
      },
    })
    await host.observe(signal)
    const targets = scopes.map((scope, i) => ({ id: `n${i}`, role: scope.target.role, name: scope.target.name, ref: `@s1:e${i + 1}`, observationId: 'o1' }))
    expect(host.canBatch(targets)).toBe(true)
    expect(host.canBatch([targets[1]!, targets[0]!, targets[2]!])).toBe(false)
    navigation = true; await host.observe(signal); expect(host.canBatch(targets)).toBe(false)
    navigation = false; await host.observe(signal)
    const result = await host.guardedCall({ name: 'computer_batch', args: { observation_id: 'o1', steps: targets.map(item => ({ action: 'click', target: { kind: 'ref', ref: item.ref, observation_id: item.observationId } })) }, nodeIds: ['a', 'b', 'c'], signal, deadline: 100 })
    expect(result.kind).toBe('allowed'); expect(sent).toHaveLength(1); expect(host.metrics.nativeBatchSteps).toBe(3)
    expect(host.canBatch(targets)).toBe(false)
    const notDeclared = createPlanHost({ ...input, batch_groups: [] }, { windowId: 'w-1', signal, now: () => 1, sleep: async () => {}, isCurrent: () => true, authorize: async () => true, execute: async () => ({ ok: false }) })
    expect(notDeclared.canBatch(targets)).toBe(false)
  })
  test('zero foreground or an already expired deadline prevents delivery', async () => {
    const f = fixture(); f.setFocus('w-0'); expect((await f.host.observe(f.signal.signal)).kind).toBe('stopped')
    const g = fixture(); await g.host.observe(g.signal.signal)
    const stopped = await g.host.guardedCall({ ...call, deadline: 0 })
    expect(stopped.kind).toBe('stopped'); expect(g.calls).not.toContain('exec:computer_batch')
  })
  test('a late approval after the deadline never dispatches', async () => {
    let now = 1, release!: (allowed: boolean) => void, sent = 0
    const signal = new AbortController().signal
    const host = createPlanHost(request(), { windowId: 'w-1', signal, now: () => now, sleep: async () => {}, isCurrent: () => true,
      authorize: async name => name === 'computer_click' ? await new Promise<boolean>(resolve => { release = resolve }) : true,
      execute: async (name, args) => {
        if (name === 'computer_observe' && args.kind === 'windows') return { ok: true, windows: [{ id: 'w-99', is_focused: true }] }
        if (name === 'computer_observe') return { ok: true, observation: { observation_id: 'o1' }, snapshot: { snapshot_id: 's1', ref_count: 1, window: { id: 'w-1' }, complete: true, tree: { role: 'window', children: [{ ...parent, children: [{ ...button, ref_id: '@s1:e1', available_actions: ['Click'] }] }] } } }
        sent++; return { ok: true }
      },
    })
    await host.observe(signal)
    const pending = host.guardedCall({ ...call, signal, deadline: 10 })
    await Promise.resolve(); now = 11; release(true)
    expect(await pending).toMatchObject({ kind: 'stopped', delivery: 'not_sent' }); expect(sent).toBe(0)
  })
  test('object scope requires the independently specified current value', async () => {
    const input = { ...request(), object_scope: { ...scope, field: 'name' as const, equals: '2 倍' } }
    let name = '2 倍'; const signal = new AbortController().signal
    const host = createPlanHost(input, { windowId: 'w-1', signal, now: () => 0, sleep: async () => {}, isCurrent: () => true, authorize: async () => true,
      execute: async (_tool, args) => args.kind === 'windows' ? { ok: true, windows: [{ id: 'w-99', is_focused: true }] } : { ok: true, observation: { observation_id: 'o1' }, snapshot: { snapshot_id: 's1', ref_count: 1, window: { id: 'w-1' }, complete: true, tree: { role: 'window', children: [{ ...parent, children: [{ ...button, name, ref_id: '@s1:e1' }] }] } } },
    })
    const first = await host.observe(signal); expect(first.kind === 'observed' && !!first.observation.scopeId).toBe(true)
    name = 'changed'; const second = await host.observe(signal); expect(second).toMatchObject({ kind: 'stopped', reason: 'object_scope_changed' })
  })
  test('protected ancestor prevents target authorization and desktop fallback', async () => {
    const calls: string[] = [], signal = new AbortController().signal
    const host = createPlanHost(request(), { windowId: 'w-1', signal, now: () => 0, sleep: async () => {}, isCurrent: () => true, authorize: async () => true,
      execute: async (name, args) => { calls.push(name); return args.kind === 'windows' ? { ok: true, windows: [{ id: 'w-99', is_focused: true }] } : { ok: true, observation: { observation_id: 'o1' }, snapshot: { snapshot_id: 's1', ref_count: 1, window: { id: 'w-1' }, complete: true, tree: { role: 'window', children: [{ ...parent, states: ['sensitive'], children: [{ ...button, ref_id: '@s1:e1', available_actions: ['Click'] }] }] } } } },
    })
    await host.observe(signal); expect(host.permitTarget(bound)).toBe(false)
    expect(await host.assessTarget(bound, signal)).toBe('unknown'); expect(calls).not.toContain('desktop')
  })
  test('protected flags on multiple ancestor levels prevent reading and action delivery', async () => {
    for (const marker of [{ sensitive: true }, { isSensitive: true }, { is_sensitive: true }, { protected: true }, { isProtected: true }, { is_protected: true }, { password: true }, { isPassword: true }, { is_password: true }, { role: 'PasswordPane' }, { states: ['SENSITIVE'] }]) {
      const calls: string[] = [], signal = new AbortController().signal
      const host = createPlanHost(request(), { windowId: 'w-1', signal, now: () => 0, sleep: async () => {}, isCurrent: () => true, authorize: async () => true,
        execute: async (name, args) => { calls.push(name); return args.kind === 'windows' ? { ok: true, windows: [{ id: 'w-99', is_focused: true }] } : { ok: true, observation: { observation_id: 'o1' }, snapshot: { snapshot_id: 's1', ref_count: 1, window: { id: 'w-1' }, complete: true, tree: { role: 'window', children: [{ role: 'pane', ...marker, children: [{ ...parent, children: [{ ...button, ref_id: '@s1:e1', available_actions: ['Click'], value: 'secret' }, { role: 'text', name: '尺寸', value: '2400 × 1600' }] }] }] } } } },
      })
      const observed = await host.observe(signal); if (observed.kind !== 'observed') throw new Error('fixture')
      expect(host.readScope(observed.observation, scope, 'value')).toBeUndefined()
      expect(await host.verifyGoal(observed.observation, { size: '2400 × 1600' }, signal)).toBe('unknown')
      expect((await host.guardedCall(call)).kind).toBe('stopped')
      expect(calls).not.toContain('computer_batch'); expect(calls).not.toContain('desktop')
    }
  })
  test('automation IDs do not match a different native identity kind', async () => {
    const signal = new AbortController().signal
    const input = { ...request(), allowed_targets: [{ within: parent, target: { role: 'button', automation_id: 'stable' } }] }
    const host = createPlanHost(input, { windowId: 'w-1', signal, now: () => 0, sleep: async () => {}, isCurrent: () => true, authorize: async () => true,
      execute: async (_name, args) => args.kind === 'windows' ? { ok: true, windows: [{ id: 'w-99', is_focused: true }] } : { ok: true, observation: { observation_id: 'o1' }, snapshot: { snapshot_id: 's1', ref_count: 1, window: { id: 'w-1' }, complete: true, tree: { role: 'window', children: [{ ...parent, children: [{ role: 'button', ref_id: '@s1:e1', native_id: { kind: 'other', value: 'stable' }, available_actions: ['Click'] }] }] } } },
    })
    await host.observe(signal)
    expect(host.permitTarget({ id: '', role: 'button', ref: '@s1:e1', observationId: 'o1' })).toBe(false)
  })
  test('rejects incomplete, duplicate-reference, and changed snapshots before binding', async () => {
    const signal = new AbortController().signal
    for (const corruption of ['duplicate', 'count', 'truncated']) {
      const host = createPlanHost(request(), { windowId: 'w-1', signal, now: () => 0, sleep: async () => {}, isCurrent: () => true, authorize: async () => true,
        execute: async (_name, args) => args.kind === 'windows' ? { ok: true, windows: [{ id: 'w-99', is_focused: true }] } : { ok: true, observation: { observation_id: 'o1' }, snapshot: { snapshot_id: 's1', ref_count: corruption === 'count' ? 2 : 1, window: { id: 'w-1' }, complete: true, tree: { role: 'window', children: [{ ...parent, ...(corruption === 'truncated' ? { subtree_truncated: true } : {}), children: [{ ...button, ref_id: '@s1:e1' }, ...(corruption === 'duplicate' ? [{ role: 'button', name: 'other', ref_id: '@s1:e1' }] : [])] }] } } },
      })
      expect(await host.observe(signal)).toMatchObject({ kind: 'stopped', reason: 'observation_unavailable' })
      expect(host.permitTarget(bound)).toBe(false)
    }
  })
  test('contradictory enabled state is unknown and cannot authorize a batch', async () => {
    const signal = new AbortController().signal
    const host = createPlanHost(request(), { windowId: 'w-1', signal, now: () => 0, sleep: async () => {}, isCurrent: () => true, authorize: async name => name !== 'desktop',
      execute: async (_name, args) => args.kind === 'windows' ? { ok: true, windows: [{ id: 'w-99', is_focused: true }] } : { ok: true, observation: { observation_id: 'o1' }, snapshot: { snapshot_id: 's1', ref_count: 1, window: { id: 'w-1' }, complete: true, tree: { role: 'window', children: [{ ...parent, children: [{ ...button, ref_id: '@s1:e1', enabled: true, states: ['disabled'], available_actions: ['Click'] }] }] } } },
    })
    await host.observe(signal); expect(await host.assessTarget(bound, signal)).toBe('unknown')
  })
  test('independent freshness requires delivered action and changed field in the same object scope', async () => {
    const item = request(), status = item.goals[0]!, signal = new AbortController().signal
    const input = { ...item, object_scope: { ...scope, field: 'name' as const, equals: '2 倍' }, goals: [{ ...status, fresh_after: scope }] }
    let value = 'old', sent = false
    const host = createPlanHost(input, { windowId: 'w-1', signal, now: () => 1, sleep: async () => {}, isCurrent: () => true, authorize: async () => true,
      execute: async (name, args) => {
        if (name === 'computer_observe' && args.kind === 'windows') return { ok: true, windows: [{ id: 'w-99', is_focused: true }] }
        if (name === 'computer_observe') return { ok: true, observation: { observation_id: 'o1' }, snapshot: { snapshot_id: 's1', ref_count: 1, window: { id: 'w-1' }, complete: true, tree: { role: 'window', children: [{ ...parent, children: [{ ...button, ref_id: '@s1:e1', available_actions: ['Click'] }, { role: 'text', name: '尺寸', value, native_id: { kind: 'fixture', value: 'size' } }] }] } } }
        sent = true; return { ok: true, receipts: [{ index: 0, delivery: 'delivered' }] }
      },
    })
    const old = await host.observe(signal); if (old.kind !== 'observed') throw Error('fixture')
    expect(await host.verifyGoal(old.observation, { size: 'old' }, signal)).toBe(false)
    expect((await host.guardedCall({ ...call, signal })).kind).toBe('allowed'); expect(sent).toBe(true)
    const unchanged = await host.observe(signal); if (unchanged.kind !== 'observed') throw Error('fixture')
    expect(await host.verifyGoal(unchanged.observation, { size: 'old' }, signal)).toBe(false)
    value = 'new'; const changed = await host.observe(signal); if (changed.kind !== 'observed') throw Error('fixture')
    expect(await host.verifyGoal(changed.observation, { size: 'new' }, signal)).toBe(true)
  })
  test('preserves known receipt and original failure when post-action observation is denied', async () => {
    const signal = new AbortController().signal; let dispatched = false, published: unknown
    const receiptBody = { ok: false, error: { code: 'NATIVE_TIMEOUT' }, receipts: [{ index: 0, delivery: 'delivered' }, { index: 1, delivery: 'unknown' }, { index: 2, delivery: 'not_sent' }] }
    const scopes = ['A', 'B', 'C'].map(name => ({ within: parent, target: { role: 'button', name } }))
    const input = runPlanInputSchema.parse(JSON.parse(JSON.stringify({ window_id: 'w-1', recipe: {}, inputs: {}, allowed_targets: scopes, allowed_outputs: [], goals: [{ ...scopes[0], field: 'value', equals: true }], batch_groups: [{ targets: scopes, effects: scopes.map(scope => ({ ...scope, field: 'value', equals: true })), stable_layout: true, allow_inflight: true }] })))
    const host = createPlanHost(input, { windowId: 'w-1', signal, now: () => 1, sleep: async () => {}, isCurrent: () => true,
      authorize: async (name, args) => !(dispatched && name === 'computer_observe' && args.kind === 'controls'),
      execute: async (name, args) => {
        if (name === 'computer_observe' && args.kind === 'windows') return { ok: true, windows: [{ id: 'w-99', is_focused: true }] }
        if (name === 'computer_observe') return { ok: true, observation: { observation_id: 'o1' }, snapshot: { snapshot_id: 's1', ref_count: 3, window: { id: 'w-1' }, complete: true, tree: { role: 'window', children: [{ ...parent, children: scopes.map((scope, i) => ({ ...scope.target, ref_id: `@s1:e${i + 1}`, value: false, available_actions: ['Click'] })) }] } } }
        dispatched = true; return receiptBody
      },
    })
    await host.observe(signal)
    const result = await host.guardedCall({ name: 'computer_batch', args: { observation_id: 'o1', steps: scopes.map((_, i) => ({ action: 'click', target: { kind: 'ref', ref: `@s1:e${i + 1}`, observation_id: 'o1' } })) }, nodeIds: ['a','b','c'], signal, deadline: 100, reportDelivery: body => { published = body } })
    expect(published).toEqual(receiptBody)
    expect(result).toMatchObject({ kind: 'allowed', result: { ...receiptBody, post_verification: 'post_dispatch_state_unknown' } })
  })
})
