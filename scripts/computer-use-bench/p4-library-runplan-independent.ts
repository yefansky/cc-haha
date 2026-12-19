import { strict as assert } from 'node:assert'
import { randomBytes, createHash } from 'node:crypto'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createPlanLibrary } from '../../src/utils/computerUse/recipes/library/index.js'
import { buildRepairVariant } from '../../src/utils/computerUse/recipes/repair/variant.js'
import { reuseVerifiedRepair } from '../../src/utils/computerUse/recipes/repair/memory.js'
import { runPlan, type PlanHost } from '../../src/utils/computerUse/recipes/runtime.js'

const base = resolve('G:/tmp/cc-haha-cu-bench-20261219'), run = process.argv[2]
if (!run || !resolve(run).toLowerCase().startsWith(base.toLowerCase() + '\\')) throw Error('fresh task directory required')
await mkdir(run)
const files = ['scripts/computer-use-bench/p4-library-runplan-independent.ts']
for await (const file of new Bun.Glob('src/utils/computerUse/recipes/**/*.{ts,json}').scan({ onlyFiles: true })) files.push(file)
files.sort()
const hashes = async () => Object.fromEntries(await Promise.all(files.map(async f => [f, createHash('sha256').update(await readFile(f)).digest('hex')])))
const before = await hashes(), seed = randomBytes(4).readUInt32LE(); let random = seed || 1
const next = () => { random ^= random << 13; random ^= random >>> 17; random ^= random << 5; return random >>> 0 }
const target = (role: string, automationId: string) => ({ within: { role: 'window', automationId: 'frame' }, role, automationId })
const exists = (id: string) => ({ target: id, field: 'exists', equals: { literal: true } })
const original: any = { formatVersion: 1, id: 'independent.switch', revision: 1, title: 'owned fixture', appliesTo: { app: 'fixture', page: 'owned' }, requires: ['controls.observe', 'controls.read', 'controls.click'], limits: { maxExpandedNodes: 30, maxActions: 10, totalMs: 10000 }, subplans: {}, root: { inputs: {}, outputs: {}, targets: { old: target('button', 'old'), exit: target('pane', 'exit'), finish: target('button', 'finish'), result: target('pane', 'result') }, entry: 'old', nodes: { old: { kind: 'click', target: 'old', effect: exists('exit'), next: 'suffix' }, suffix: { kind: 'click', target: 'finish', effect: exists('result'), next: 'done' }, done: { kind: 'finish', outcome: 'success', verify: [exists('result')] } } } }
const digest = createHash('sha256').update(JSON.stringify(original)).digest('hex'), originalFile = join(run, 'original.json')
await writeFile(originalFile, JSON.stringify(original))
const library = createPlanLibrary({ root: join(run, 'library') }); let generation = 0
const baseSelection = await library.importFile(originalFile, 'preview', generation++)
const ids: Record<string, string> = { A: 'old' }, scopes: Record<string, any> = {}
for (const key of ['B', 'C', 'V'].sort(() => (next() & 1) ? 1 : -1)) {
  ids[key] = `nav${key}${next().toString(16)}`
  const step = { target: target('button', ids[key]!), contractId: 'nav', effectTarget: target('pane', 'exit'), effect: exists('exit') } as const
  const variant = buildRepairVariant(original, 'old', [step]); assert(variant)
  const scope = { app: 'fixture', intent: 'preview', layout: key === 'V' ? 'B' : key, version: key === 'V' ? 'v2' : 'v1', baseDigest: digest }
  await library.storeVerifiedRepair(variant, original, { ...scope, id: `repair${key}`, status: 'verified', relation: [{ parentContractId: 'root', contractId: 'nav' }], reason: 'confirmed' }, generation++)
  scopes[key] = scope
}
type Mode = 'allow' | 'deny' | 'revoke'
const results: object[] = []
async function exercise(key: string, mode: Mode = 'allow') {
  const abort = new AbortController(), events: string[] = []; let stage = 0, tick = 0
  const node = (role: string, id: string, ref?: string) => ({ role, native_id: { kind: 'automation_id', value: id }, ...(ref ? { ref_id: ref } : {}) })
  const host: PlanHost = { windowId: 'owned', signal: abort.signal, now: () => tick, sleep: async ms => { tick += ms },
    observe: async () => ({ kind: 'observed', observation: { observationId: 'o1', windowId: 'owned', focus: 'confirmed', snapshot: { window: { id: 'owned' }, snapshot_id: 's1', complete: true, ref_count: stage < 2 ? 1 : 0, tree: { ...node('window', 'frame'), children: stage === 0 ? [node('button', ids[key]!, '@s1:e1')] : stage === 1 ? [node('pane', 'exit'), node('button', 'finish', '@s1:e2')] : [node('pane', 'exit'), node('pane', 'result')] } } } }),
    permitTarget: () => mode !== 'deny', assessTarget: async () => 'actionable', canBatch: () => false,
    guardedCall: async call => { const steps = (call.args as any).steps; assert.equal(steps.length, 1); const ref = steps[0].target.ref; assert.equal(ref, stage === 0 ? '@s1:e1' : '@s1:e2'); events.push(stage === 0 ? ids[key]! : 'finish'); stage++; if (mode === 'revoke' && stage === 1) abort.abort(); return { kind: 'allowed', result: { ok: true, receipts: [{ index: 0, delivery: 'delivered' }] } } },
    verifyGoal: async () => stage === 2 }
  let planResult: any
  if (key === 'A') { const resolved = await library.resolveSelection(baseSelection); assert.equal(resolved.kind, 'plan'); if (resolved.kind !== 'plan') throw Error('base missing'); planResult = await runPlan(resolved.recipe, {}, host) }
  else {
    const outcome = await reuseVerifiedRepair(library, scopes[key], { signal: abort.signal, now: () => tick, deadline: 10000, verifyApplicable: async () => true, execute: async variant => { planResult = await runPlan(variant, {}, host); return planResult.outcome === 'success' ? 'completed' : 'stopped' }, verifyFinal: async () => stage === 2 })
    if (mode === 'allow') assert.equal(outcome.kind, 'success'); else assert.notEqual(outcome.kind, 'success')
  }
  if (mode === 'allow') { assert.equal(planResult.outcome, 'success', JSON.stringify(planResult)); assert.deepEqual(events, [ids[key], 'finish']); assert.equal(stage, 2) }
  else if (mode === 'deny') assert.deepEqual(events, [])
  else assert.deepEqual(events, [ids[key]])
  results.push({ key, mode, outcome: planResult?.outcome ?? 'stopped', events, visibleResult: stage === 2 })
}
for (const key of ['A', 'B', 'C', 'B', 'A', 'V', 'B']) await exercise(key)
await exercise('B', 'deny'); await exercise('C', 'revoke')
await library.setRepairStatus('repairB', 'disabled', generation++)
let forbidden = 0
const disabled = await reuseVerifiedRepair(library, scopes.B, { signal: new AbortController().signal, now: () => 0, deadline: 10000, verifyApplicable: async () => true, execute: async () => { forbidden++; return 'completed' }, verifyFinal: async () => true })
assert.equal(disabled.kind, 'miss'); assert.equal(forbidden, 0)
await exercise('C'); await exercise('V'); await exercise('A')
const after = await hashes(), stable = JSON.stringify(before) === JSON.stringify(after)
await writeFile(join(run, 'receipt.json'), JSON.stringify({ seed, results, disabled: disabled.kind, stable, before, after, layer: 'local library API and actual runPlan with synthetic guarded receiver; no real OS, formal wrapper or application' }, null, 2))
assert(stable, 'source changed during run'); console.log(JSON.stringify({ seed, results, disabled: disabled.kind, stable }))
