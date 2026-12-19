import { describe, expect, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { repairFromCurrent, type RepairHost } from './engine.js'
import { buildRepairVariant, repairSegment } from './variant.js'
import { repairAndContinue, type ContinuationHost } from './orchestrate.js'

async function fixture() {
  const base = JSON.parse((await readFile('src/utils/computerUse/recipes/examples/preview-size.v1.json')).toString())
  let open = false, sends = 0
  const controller = new AbortController()
  const host: RepairHost = {
    windowId: 'w', candidateRoles: ['button'], signal: controller.signal, now: () => performance.now(), deadline: performance.now() + 1000,
    observe: async () => ({ windowId: 'w', observationId: 'o', focus: 'confirmed', snapshot: { window: { id: 'w' }, snapshot_id: 's', complete: true, ref_count: 1, tree: { role: 'window', name: 'Canvas', children: [{ role: 'toolbar', name: 'Moved', children: [{ role: 'button', name: 'Options', ref_id: '@s:e1' }] }] } } }),
    classify: async target => target.name === 'Options' ? { kind: 'reversible_navigation', contractId: 'open_options', effectTarget: { within: { role: 'window', name: 'Canvas' }, role: 'pane', name: 'Panel' }, effect: { target: 'panel', field: 'exists', equals: { literal: true } } } : undefined,
    goalState: async () => open ? { kind: 'confirmed', exitToken: 'trusted-test-token' } : { kind: 'not_yet' },
    navigate: async () => { sends++; open = true; return { delivery: 'delivered', effect: 'verified' } },
    approveVariant: async () => true,
  }
  return { host, base, controller, sends: () => sends }
}

describe('bounded repair orchestration', () => {
  const allowed = (original: any) => ({ original, failedNode: 'file', confirmedPrefix: [], strictOriginal: false, priorDelivery: 'confirmed', permission: 'allowed' } as const)
  test('discovers a current-tree entry, observes its effect and validates a candidate', async () => {
    const f = await fixture(); const result = await repairFromCurrent(f.host, allowed(f.base))
    expect(result.kind).toBe('ready'); expect(f.sends()).toBe(1)
    if (result.kind === 'ready') { expect(result.steps[0]?.target.within.name).toBe('Moved'); expect(result.variant.root.nodes.file).not.toEqual(f.base.root.nodes.file) }
  })
  test('strict version, unknown delivery and unapproved variant cannot continue', async () => {
    const strict = await fixture(); expect((await repairFromCurrent(strict.host, { ...allowed(strict.base), strictOriginal: true })).kind).toBe('stopped'); expect(strict.sends()).toBe(0)
    const unknown = await fixture(); unknown.host.navigate = async () => ({ delivery: 'unknown', effect: 'not_verified' })
    const stopped = await repairFromCurrent(unknown.host, allowed(unknown.base))
    expect(stopped).toMatchObject({ kind: 'stopped', reason: 'navigation_unconfirmed', delivery: 'unknown' })
    const rejected = await fixture(); rejected.host.approveVariant = async () => false
    expect(await repairFromCurrent(rejected.host, allowed(rejected.base))).toMatchObject({ kind: 'stopped', reason: 'variant_unapproved' })
  })
  test('unknown previous delivery, denied permission and already-satisfied goal do not explore', async () => {
    const f = await fixture()
    expect(await repairFromCurrent(f.host, { ...allowed(f.base), priorDelivery: 'unknown' })).toMatchObject({ reason: 'prior_delivery_unknown' })
    expect(await repairFromCurrent(f.host, { ...allowed(f.base), permission: 'denied' })).toMatchObject({ reason: 'permission_unavailable' })
    f.host.goalState = async () => ({ kind: 'confirmed', exitToken: 'trusted-test-token' })
    expect(await repairFromCurrent(f.host, allowed(f.base))).toMatchObject({ reason: 'already_satisfied' })
    expect(f.sends()).toBe(0)
  })
  test('multiple reversible entries require independently proven unique choice after a confirmed prefix', async () => {
    const f = await fixture(); const observe = f.host.observe
    f.host.observe = async signal => {
      const result = await observe(signal); const snap = result.snapshot as any
      snap.ref_count = 2; snap.tree.children[0].children.push({ role: 'button', name: 'Other', ref_id: '@s:e2' })
      return result
    }
    const classify = f.host.classify
    f.host.classify = async (target, signal) => target.name === 'Other'
      ? { kind: 'reversible_navigation', contractId: 'other', effectTarget: { within: { role: 'window', name: 'Canvas' }, role: 'pane', name: 'Other panel' }, effect: { target: 'panel', field: 'exists', equals: { literal: true } } }
      : classify(target, signal)
    expect(await repairFromCurrent(f.host, { ...allowed(f.base), failedNode: 'export' })).toMatchObject({ reason: 'candidate_ambiguity' })
    expect(f.sends()).toBe(0)
    f.host.chooseCandidate = async () => ({ contractId: 'open_options', evidence: 'reachable_exit' })
    const result = await repairFromCurrent(f.host, { ...allowed(f.base), failedNode: 'export', confirmedPrefix: ['file'] })
    expect(result.kind).toBe('ready'); expect(f.sends()).toBe(1)
    if (result.kind === 'ready') {
      expect(result.variant.root.nodes.file).toEqual(f.base.root.nodes.file)
      expect(result.variant.root.nodes.export).not.toEqual(f.base.root.nodes.export)
    }
  })
  test('clock reversal and cancellation before a queued callback do not dispatch', async () => {
    const reversed = await fixture(); let calls = 0
    reversed.host.now = () => ++calls === 1 ? 10 : 9
    expect((await repairFromCurrent(reversed.host, allowed(reversed.base))).kind).toBe('stopped')
    expect(reversed.sends()).toBe(0)
    const cancelled = await fixture()
    cancelled.host.classify = async () => { cancelled.controller.abort(); return undefined }
    expect((await repairFromCurrent(cancelled.host, allowed(cancelled.base))).kind).toBe('stopped')
    expect(cancelled.sends()).toBe(0)
  })
  test('replaces an isolated two-click obsolete segment and retains its original exit test', async () => {
    const f = await fixture()
    const effect = { target: 'panel', field: 'exists', equals: { literal: true } } as const
    const step = { target: { within: { role: 'toolbar', name: 'Moved' }, role: 'button', name: 'Options' }, contractId: 'nav', effectTarget: { within: { role: 'window', name: 'Canvas' }, role: 'pane', name: 'Panel' }, effect }
    const variant = buildRepairVariant(f.base, 'more', [step, step], 'exportNarrow')!
    expect(variant).toBeDefined()
    expect(variant.root.nodes.exportNarrow).toBeUndefined()
    const originalExit = f.base.root.nodes.exportNarrow.effect
    expect(Object.values(variant.root.nodes).some((node: any) => node.kind === 'branch' && JSON.stringify(node.condition) === JSON.stringify(originalExit) && node.whenTrue === 'image')).toBe(true)
    expect(f.base.root.nodes.exportNarrow.kind).toBe('click')
    expect(repairSegment(f.base, 'preview')).toBeUndefined()
  })
  test('continues at the verified exit, independently checks final goal and does not learn when disabled', async () => {
    const f = await fixture(); let resumed = '', recorded = 0, finalReads = 0
    const host: ContinuationHost = { ...f.host, resumeFromVerifiedExit: async (_variant, next) => { resumed = next; return 'completed' }, verifyFinal: async () => { finalReads++; return true }, recordOutcome: async () => { recorded++ } }
    const result = await repairAndContinue(host, { ...allowed(f.base), learning: false })
    expect(result).toMatchObject({ outcome: 'success', learned: false })
    expect(resumed).toBe('checkMore'); expect(finalReads).toBe(1); expect(recorded).toBe(0); expect(f.sends()).toBe(1)
  })
  test('independent final uncertainty stops and records failure without saving a variant', async () => {
    const f = await fixture(); const records: unknown[] = []
    const host: ContinuationHost = { ...f.host, resumeFromVerifiedExit: async () => 'completed', verifyFinal: async () => 'unknown', recordOutcome: async value => { records.push(value) } }
    const result = await repairAndContinue(host, { ...allowed(f.base), learning: true })
    expect(result).toMatchObject({ outcome: 'pause', reason: 'final_unconfirmed', learned: true })
    expect(records).toEqual([{ status: 'failed', contracts: ['open_options'] }])
  })
  test('a timed out in-flight memory write is unknown and never retried', async () => {
    const f = await fixture(); let writes = 0
    const host: ContinuationHost = { ...f.host, deadline: performance.now() + 100, resumeFromVerifiedExit: async () => 'completed', verifyFinal: async () => 'unknown', recordOutcome: async () => { writes++; await new Promise(() => {}) } }
    const result = await repairAndContinue(host, { ...allowed(f.base), learning: true })
    expect(result).toMatchObject({ outcome: 'pause', learningStatus: 'unknown', learned: false })
    expect(writes).toBe(1)
  })
})
