import { findScoped } from '../../src/utils/computerUse/planHost.js'
import { locate } from '../../src/utils/computerUse/recipes/snapshot.js'
import type { PlanObservation } from '../../src/utils/computerUse/recipes/runtime.js'
import type { Frame } from '../../src/utils/computerUse/recipes/snapshot.js'

// A transparent algorithm comparison, not a reconstructed old product timing.
const parent = { role: 'group', name: 'panel' }
const scopes = Array.from({ length: 64 }, (_, i) => ({ within: parent, target: { role: 'button', name: `target-${i}` } }))
const targets = Object.fromEntries(scopes.map((scope, i) => [`t${i}`, { within: parent, role: scope.target.role, name: scope.target.name }]))
const frame: Frame = { plan: { inputs: {}, outputs: {}, targets, entry: 'done', nodes: {} }, inputs: {}, outputs: {}, baselines: new Map() }
function makeSnapshot(distractors: number, variant = 'normal') {
  const children: Array<Record<string, unknown>> = Array.from({ length: distractors }, (_, i) => ({ role: 'button', name: `other-${i}` }))
  children.push(...scopes.map((scope, i) => ({ role: 'button', name: scope.target.name, ref_id: `@bench:e${i + 1}` })))
  const panel: Record<string, unknown> = { ...parent, children }
  if (variant === 'sensitive') panel.sensitive = true
  if (variant === 'truncated') panel.subtree_truncated = true
  if (variant === 'duplicateRef') children[1]!.ref_id = children[0]!.ref_id
  if (variant === 'duplicateTarget') children.push({ role: 'button', name: 'target-0', ref_id: '@bench:e65' })
  return { snapshot_id: 'bench', ref_count: variant === 'duplicateTarget' ? 65 : 64, window: { id: 'w-1' }, complete: true, tree: { role: 'window', children: [panel] } }
}
const observation = (snapshot: unknown): PlanObservation => ({ observationId: 'bench', windowId: 'w-1', focus: 'confirmed', snapshot })
const reference = (obs: PlanObservation, i: number) => { const value = locate(obs, frame, `t${i}`); return value.state === 'found' ? true : value.state === 'missing' ? false : undefined }
const indexed = (obs: PlanObservation, i: number) => findScoped(obs.snapshot, scopes[i]!) ? true : reference(obs, i)
for (const kind of ['normal', 'sensitive', 'truncated', 'duplicateRef', 'duplicateTarget']) {
  const a = observation(makeSnapshot(10, kind)), b = observation(makeSnapshot(10, kind))
  for (let i = 0; i < 64; i++) if (reference(a, i) !== indexed(b, i)) throw new Error(`Semantic mismatch: ${kind} ${i}`)
}
const quantile = (values: number[], fraction: number) => [...values].sort((a,b) => a-b)[Math.ceil(values.length * fraction) - 1]!
async function sample(distractors: number) {
  const results: { scan: number[]; indexed: number[] } = { scan: [], indexed: [] }
  for (let round = 0; round < 35; round++) {
    const pair = [observation(makeSnapshot(distractors)), observation(makeSnapshot(distractors))]
    for (const method of round % 2 ? ['indexed', 'scan'] as const : ['scan', 'indexed'] as const) {
      const obs = method === 'scan' ? pair[0]! : pair[1]!, start = performance.now()
      for (let i = 0; i < 64; i++) if ((method === 'scan' ? reference(obs, i) : indexed(obs, i)) !== true) throw new Error('Unexpected result')
      const elapsed = performance.now() - start
      if (round >= 5) results[method].push(elapsed)
    }
  }
  return Object.fromEntries(Object.entries(results).map(([method, values]) => [method, { medianMs: quantile(values, .5), p95Ms: quantile(values, .95), n: values.length }]))
}
console.log(JSON.stringify({ label: 'local algorithm comparison, not old product or end-to-end', warmupPairs: 5, measuredPairs: 30, scopes: 64, includesIndexBuild: true, semanticCases: ['normal','sensitive','truncated','duplicateRef','duplicateTarget'], small: await sample(8), distractors1000: await sample(1000) }, null, 2))
