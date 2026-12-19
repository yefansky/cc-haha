import { expect, test } from 'bun:test'
import { createPlanHost } from './planHost.js'
import { runPlanInputSchema } from './planTool.js'

test('ten fresh snapshots with 1000 same-role distractors preserve unique target binding', async () => {
  const within = { role: 'group', name: 'Panel' }
  const scopes = Array.from({ length: 64 }, (_, i) => ({ within, target: { role: 'button', name: `Allowed ${i}` } }))
  const input = runPlanInputSchema.parse(JSON.parse(JSON.stringify({ window_id: 'w-1', recipe: {}, inputs: {}, allowed_targets: scopes, allowed_outputs: [], batch_groups: [], goals: [{ ...scopes[63], field: 'exists', equals: true }] })))
  const signal = new AbortController().signal; let serial = 0
  const host = createPlanHost(input, { windowId: 'w-1', signal, now: () => performance.now(), sleep: async () => {}, isCurrent: () => true, authorize: async () => true,
    execute: async (_name, args) => {
      if (args.kind === 'windows') return { ok: true, windows: [{ id: 'w-99', is_focused: true }] }
      const sid = `s${++serial}`, children = Array.from({ length: 1000 }, (_, i) => ({ role: 'button', name: `Distractor ${i}` }))
      children.push({ role: 'button', name: 'Allowed 63', ref_id: `@${sid}:e1` } as never)
      return { ok: true, observation: { observation_id: `o${serial}` }, snapshot: { snapshot_id: sid, ref_count: 1, window: { id: 'w-1' }, complete: true, tree: { role: 'window', children: [{ ...within, children }] } } }
    },
  })
  const started = performance.now()
  for (let i = 1; i <= 10; i++) {
    const result = await host.observe(signal)
    expect(result.kind).toBe('observed')
    expect(host.permitTarget({ id: '', role: 'button', name: 'Allowed 63', ref: `@s${i}:e1`, observationId: `o${i}` })).toBe(true)
    expect(host.permitTarget({ id: '', role: 'button', name: 'Allowed 63', ref: '@s0:e1', observationId: `o${i}` })).toBe(false)
  }
  console.log(`host-scale-ms=${(performance.now() - started).toFixed(2)} snapshots=10 distractors=1000 scopes=64`)
})
