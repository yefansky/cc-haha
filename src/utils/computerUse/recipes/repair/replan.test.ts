import { describe, expect, test } from 'bun:test'
import type { Recipe } from '../schema.js'
import { buildEquivalentReplan, type EquivalentExitContract } from './replan.js'
import type { RepairStep } from './engine.js'
import { validateRecipe } from '../validate.js'
import { repairAndContinue, type ContinuationHost } from './orchestrate.js'

const locator = (name: string) => ({ within: { role: 'window', automationId: 'window' }, role: 'button', automationId: name })
const exists = (target: string) => ({ target, field: 'exists', equals: { literal: true } } as const)
function fixture() {
  const original: Recipe = { formatVersion: 1, id: 'plan', revision: 1, title: 'Example', appliesTo: { app: 'app', page: 'page' }, requires: ['controls.observe', 'controls.click', 'controls.read'], limits: { maxExpandedNodes: 40, maxActions: 10, totalMs: 10000 }, subplans: {}, root: { inputs: {}, outputs: {}, targets: { first: locator('first'), second: locator('second'), old: locator('old'), final: locator('final') }, entry: 'a', nodes: {
    a: { kind: 'click', target: 'first', effect: exists('old'), next: 'b' },
    b: { kind: 'click', target: 'second', effect: exists('old'), next: 'done' },
    done: { kind: 'finish', outcome: 'success', verify: [exists('final')] },
  } } }
  const step: RepairStep = { target: locator('newAction'), contractId: 'open', effectTarget: locator('newPanel'), effect: exists('placeholder') }
  const contract: EquivalentExitContract = { contractId: 'equivalence', objectScopeContractId: 'scope', goalContractId: 'goal', forbiddenEffectsContractId: 'no_export', entry: 'a', region: ['a', 'b'], continuation: 'done', oldExitNode: 'b', oldExitEffect: exists('old'), invalidatedTargets: ['old'], replacementTarget: locator('newPanel'), replacementCondition: exists('placeholder') }
  return { original, step, contract }
}

describe('independent equivalent exit candidate', () => {
  test('replaces an isolated obsolete region while keeping the user terminal intact', () => {
    const { original, step, contract } = fixture()
    expect(validateRecipe(original)).toMatchObject({ ok: true })
    const candidate = buildEquivalentReplan(original, [step], contract, true)!
    expect(candidate).toBeDefined()
    expect(candidate.root.nodes.done).toEqual(original.root.nodes.done)
    expect(candidate.root.nodes.b).toBeUndefined()
    expect(Object.values(candidate.root.nodes).some(node => node.kind === 'branch' && node.condition.target.startsWith('replan_exit_target_'))).toBe(true)
    expect(original.root.nodes.b.kind).toBe('click')
  })
  test('refuses missing equivalence, changed old effect or invalidated downstream dependency', () => {
    const { original, step, contract } = fixture()
    expect(buildEquivalentReplan(original, [step], contract, false)).toBeUndefined()
    expect(buildEquivalentReplan(original, [step], { ...contract, oldExitEffect: exists('first') }, true)).toBeUndefined()
    expect(buildEquivalentReplan(original, [step], { ...contract, invalidatedTargets: ['final'] }, true)).toBeUndefined()
    expect(buildEquivalentReplan(original, [step], { ...contract, replacementCondition: { target: 'placeholder', field: 'exists', equals: { literal: false } } }, true)).toBeUndefined()
    const multiple = structuredClone(original)
    multiple.root.nodes.a = { kind: 'branch', condition: exists('first'), whenTrue: 'b', whenFalse: 'done', whenUnknown: 'b' }
    expect(buildEquivalentReplan(multiple, [step], contract, true)).toBeUndefined()
  })
  test('a trusted equivalent exit can be discovered and continued; missing contract sends nothing', async () => {
    const { original, contract } = fixture(); let open = false, sends = 0, next = ''
    const host: ContinuationHost = {
      windowId: 'w', candidateRoles: ['button'], signal: new AbortController().signal, now: () => performance.now(), deadline: performance.now() + 1000,
      observe: async () => ({ windowId: 'w', observationId: 'o', focus: 'confirmed', snapshot: { window: { id: 'w' }, snapshot_id: 's', complete: true, ref_count: 1, tree: { role: 'window', automation_id: 'ignored', name: 'App', children: [{ role: 'toolbar', name: 'NewArea', children: [{ role: 'button', name: 'OpenNew', ref_id: '@s:e1' }] }] } } }),
      classify: async target => target.name === 'OpenNew' ? { kind: 'reversible_navigation', contractId: 'open', effectTarget: locator('newPanel'), effect: exists('placeholder') } : undefined,
      goalState: async () => open ? { kind: 'confirmed', exitToken: 'host-token' } : { kind: 'not_yet' },
      navigate: async () => { sends++; open = true; return { delivery: 'delivered', effect: 'verified' } },
      approveVariant: async () => true,
      resumeFromVerifiedExit: async (_variant, node, token) => { next = node; return token === 'host-token' ? 'completed' : 'stopped' },
      verifyFinal: async () => true, recordOutcome: async () => {},
    }
    const options = { original, failedNode: 'a', equivalentRegion: true, confirmedPrefix: [], priorDelivery: 'not_sent', permission: 'allowed', strictOriginal: false, learning: false } as const
    expect(await repairAndContinue(host, options)).toMatchObject({ outcome: 'pause', reason: 'equivalence_unavailable' })
    expect(sends).toBe(0)
    host.resolveEquivalentContract = async () => contract
    const result = await repairAndContinue(host, options)
    expect(result).toMatchObject({ outcome: 'success', reason: 'final_confirmed' })
    expect(sends).toBe(1); expect(next).toBe('done')
    expect(result.variant?.root.nodes.done).toEqual(original.root.nodes.done)
  })
})
