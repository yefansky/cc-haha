import { strict as assert } from 'node:assert'
import { randomBytes, createHash } from 'node:crypto'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createPlanLibrary } from '../../src/utils/computerUse/recipes/library/index.js'
import { buildRepairVariant } from '../../src/utils/computerUse/recipes/repair/variant.js'
import { reuseVerifiedRepair } from '../../src/utils/computerUse/recipes/repair/memory.js'

const base = 'G:/tmp/cc-haha-cu-bench-20261219'
const run = process.argv[2]
if (!run || !resolve(run).toLowerCase().startsWith(resolve(base).toLowerCase() + '\\')) throw Error('fresh task directory required')
await mkdir(run)
const files = ['scripts/computer-use-bench/p4-library-switch-independent.ts', 'src/utils/computerUse/recipes/examples/preview-size.v1.json']
for await (const name of new Bun.Glob('src/utils/computerUse/recipes/**/*.{ts,json}').scan({ onlyFiles: true })) files.push(name)
files.sort()
const hashes = async () => Object.fromEntries(await Promise.all(files.map(async name => [name, createHash('sha256').update(await readFile(name)).digest('hex')])))
const before = await hashes(), seed = randomBytes(4).readUInt32LE(); let state = seed || 1
const next = () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return state >>> 0 }
const originalPath = 'src/utils/computerUse/recipes/examples/preview-size.v1.json'
const originalBytes = await readFile(originalPath), original = JSON.parse(originalBytes.toString())
const baseDigest = createHash('sha256').update(originalBytes).digest('hex')
const library = createPlanLibrary({ root: join(run, 'library') }), actions: string[] = [], checks: object[] = []
let generation = 0
const baseSelection = await library.importFile(originalPath, 'preview', generation++)
await library.select(baseSelection, generation++)
const scopes: Record<string, any> = {}, selections: Record<string, any> = {}, expected: Record<string, string> = {}
const order = ['B', 'C', 'V'].sort(() => (next() & 1) ? 1 : -1)
for (const key of order) {
  const suffix = `${key}${next().toString(16)}`, target = `control${suffix}`
  const step = { target: { within: { role: 'toolbar', automationId: `toolbar${suffix}` }, role: 'button', automationId: target }, contractId: 'nav', effectTarget: { within: { role: 'window', automationId: `window${suffix}` }, role: 'pane', automationId: `panel${suffix}` }, effect: { target: 'panel', field: 'exists', equals: { literal: true } } } as const
  const variant = buildRepairVariant(original, 'more', [step], 'exportNarrow'); assert(variant)
  const scope = { app: 'fixture', intent: 'preview', layout: key === 'V' ? 'layoutB' : `layout${key}`, version: key === 'V' ? 'v2' : 'v1', baseDigest }
  const stored = await library.storeVerifiedRepair(variant, original, { ...scope, id: `repair${key}`, status: 'verified', relation: [{ parentContractId: 'root', contractId: 'nav' }], reason: 'confirmed' }, generation++)
  scopes[key] = scope; selections[key] = stored.selection; expected[key] = target
}
assert.equal(selections.B.revision, selections.C.revision); assert.notEqual(selections.B.digest, selections.C.digest)
const scopeA = { ...scopes.B, layout: 'layoutA' }
async function use(key: string) {
  const scope = key === 'A' ? scopeA : scopes[key], prior = actions.length
  const host = { signal: new AbortController().signal, now: () => performance.now(), deadline: performance.now() + 10000,
    verifyApplicable: async () => true,
    execute: async (variant: typeof original) => { const id = variant.root.nodes.more.target; actions.push(variant.root.targets[id].automationId); return 'completed' as const },
    verifyFinal: async () => true }
  const result = await reuseVerifiedRepair(library, scope, host)
  if (key === 'A') { assert.equal(result.kind, 'miss'); assert.equal(actions.length, prior) }
  else { assert.equal(result.kind, 'success'); assert.equal(actions.at(-1), expected[key]); assert.equal(actions.length, prior + 1) }
  checks.push({ key, result: result.kind })
}
for (const key of ['A', 'B', 'C', 'B', 'A', 'V', 'B']) await use(key)
assert.equal((await library.findVerifiedRepairs({ ...scopes.B, version: 'v3' })).entries.length, 0)
await library.setRepairStatus('repairB', 'disabled', generation++)
const host = { signal: new AbortController().signal, now: () => performance.now(), deadline: performance.now() + 10000, verifyApplicable: async () => true, execute: async () => { throw Error('disabled variant dispatched') }, verifyFinal: async () => true }
assert.equal((await reuseVerifiedRepair(library, scopes.B, host)).kind, 'miss')
assert.equal((await library.findVerifiedRepairs(scopes.B)).entries.length, 0)
assert(!(await library.listSummaries()).entries.some(entry => entry.digest === selections.B.digest))
await assert.rejects(() => library.resolveSelection(selections.B)); await assert.rejects(() => library.select(selections.B, generation))
await assert.rejects(() => library.resolveVerifiedRepair('repairB', scopes.B, generation))
assert.deepEqual((await library.inspectState()).selected, baseSelection)
assert.equal((await library.resolveSelection(baseSelection)).kind, 'plan')
await use('C'); await use('V')
// Attempt a same-byte external-source alias after B has been disabled.
const external = join(run, 'external'); await mkdir(external)
await library.exportRepair('repairB', join(external, 'variant.json'))
const alias = { source: 'alias', id: selections.B.id, revision: selections.B.revision, digest: selections.B.digest }
await writeFile(join(external, 'manifest.json'), JSON.stringify({ formatVersion: 1, source: 'alias', entries: [{ kind: 'plan', id: alias.id, revision: alias.revision, digest: alias.digest, app: original.appliesTo.app, intent: 'preview', title: original.title, path: 'variant.json' }] }))
await library.linkDirectory(external, generation++)
const aliasVisible = (await library.listSummaries()).entries.some(e => e.source === 'alias' && e.digest === alias.digest)
let aliasResolved = false, aliasSelected = false
try { aliasResolved = (await library.resolveSelection(alias)).kind === 'plan' } catch {}
try { await library.select(alias, generation); aliasSelected = true } catch {}
const after = await hashes()
const receipt = { seed, order, checks, disabled: 'local miss; hidden from local list and selection; base preserved', externalAlias: { aliasVisible, aliasResolved, aliasSelected }, distinctDigests: selections.B.digest !== selections.C.digest, actions, before, after, sourceStable: JSON.stringify(before) === JSON.stringify(after), layer: 'local library API with trusted simulated host; no runPlan or native input' }
await writeFile(join(run, 'receipt.json'), JSON.stringify(receipt, null, 2))
assert(receipt.sourceStable, 'source changed during test')
assert(!aliasVisible && !aliasResolved && !aliasSelected, 'disabled repair escaped via external alias')
console.log(JSON.stringify({ seed, order, checks, disabled: receipt.disabled, sourceStable: receipt.sourceStable, layer: receipt.layer }))
