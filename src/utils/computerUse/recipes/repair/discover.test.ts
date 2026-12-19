import { describe, expect, test } from 'bun:test'
import type { PlanObservation } from '../runtime.js'
import { discoverCandidates } from './discover.js'
const options = () => ({ signal: new AbortController().signal, now: () => performance.now(), deadline: performance.now() + 1000, allowedRoles: ['button'] })

function observation(): PlanObservation {
  return { windowId: 'w', observationId: 'o', focus: 'confirmed', snapshot: { window: { id: 'w' }, snapshot_id: 's', complete: true, ref_count: 2, tree: { role: 'window', name: 'Canvas', children: [
    { role: 'toolbar', name: 'New toolbar', children: [{ role: 'button', name: 'Options', ref_id: '@s:e1' }] },
    { role: 'toolbar', name: 'Other', children: [{ role: 'button', name: 'Export', ref_id: '@s:e2' }] },
  ] } } }
}

describe('repair discovery', () => {
  test('discovers a new parent from the observed tree, using separate trusted semantics', async () => {
    const seen: string[] = []
    const result = await discoverCandidates(observation(), async target => {
      seen.push(String(target.name))
      return target.name === 'Options' ? { kind: 'reversible_navigation', contractId: 'nav', effectTarget: { within: { role: 'window', name: 'Canvas' }, role: 'pane', name: 'Panel' }, effect: { target: 'panel', field: 'exists', equals: { literal: true } } } : undefined
    }, options())
    expect(result.kind).toBe('ready')
    if (result.kind === 'ready') expect(result.candidates[0]?.target.within).toEqual({ role: 'toolbar', name: 'New toolbar' })
    expect(seen).toContain('Export')
  })
  test('truncation and duplicate references fail closed before classification', async () => {
    const bad = observation(); const snapshot = bad.snapshot as any
    snapshot.tree.children[0].subtree_truncated = true
    let calls = 0
    expect((await discoverCandidates(bad, async () => { calls++; return undefined }, options())).kind).toBe('unknown')
    expect(calls).toBe(0)
    const duplicate = observation(); (duplicate.snapshot as any).tree.children[1].children[0].ref_id = '@s:e1'
    expect((await discoverCandidates(duplicate, async () => undefined, options())).kind).toBe('unknown')
  })
  test('unnamed stable parent works; oversized trees and stalled classification stop', async () => {
    const value = observation(); const snap = value.snapshot as any
    delete snap.tree.children[0].name; snap.tree.children[0].native_id = { kind: 'automation_id', value: 'toolbar-id' }
    const found = await discoverCandidates(value, async target => target.name === 'Options' ? { kind: 'reversible_navigation', contractId: 'nav', effectTarget: { within: { role: 'window', name: 'Canvas' }, role: 'pane', name: 'Panel' }, effect: { target: 'panel', field: 'exists', equals: { literal: true } } } : undefined, options())
    expect(found.kind === 'ready' && found.candidates[0]?.target.within.automationId).toBe('toolbar-id')
    const large = observation(); const tree = (large.snapshot as any).tree
    tree.children.push(...Array.from({ length: 20001 }, () => ({ role: 'text', name: 'x' })))
    expect(await discoverCandidates(large, async () => undefined, options())).toEqual({ kind: 'unknown', reason: 'observation_limit' })
    const timed = { signal: new AbortController().signal, now: () => performance.now(), deadline: performance.now() + 20, allowedRoles: ['button'] }
    expect((await discoverCandidates(observation(), async () => await new Promise(() => {}), timed)).kind).toBe('unknown')
  })
  test('linearly filters a thousand unrelated nodes before full binding', async () => {
    const large = observation(); const tree = (large.snapshot as any).tree
    tree.children.push(...Array.from({ length: 1000 }, (_, i) => ({ role: 'text', name: `status${i}` })))
    let classified = 0
    const result = await discoverCandidates(large, async target => { classified++; return target.name === 'Options' ? { kind: 'reversible_navigation', contractId: 'nav', effectTarget: { within: { role: 'window', name: 'Canvas' }, role: 'pane', name: 'Panel' }, effect: { target: 'panel', field: 'exists', equals: { literal: true } } } : undefined }, options())
    expect(result.kind).toBe('ready'); expect(classified).toBe(2)
  })
  test('protected ancestor and same-name siblings never become repair candidates', async () => {
    const value = observation(); const snap = value.snapshot as any
    snap.tree.children[0] = { role: 'group', name: 'Outer', sensitive: true, children: [snap.tree.children[0]] }
    snap.tree.children[1] = { role: 'button', name: 'Options', ref_id: '@s:e2' }
    let classified = 0
    const result = await discoverCandidates(value, async () => { classified++; return undefined }, options())
    expect(result.kind).toBe('ready')
    expect(classified).toBe(0)
  })
})
