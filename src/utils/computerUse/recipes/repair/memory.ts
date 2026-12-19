import type { Recipe } from '../schema.js'
import type { createPlanLibrary } from '../library/index.js'
import type { Selection } from '../library/schema.js'

export type MemoryScope = { app: string; intent: string; layout: string; version: string; baseDigest: string }
export type VerifiedSource = Readonly<{ selection: Readonly<Selection>; generation: number; recordId: string; scope: Readonly<MemoryScope>; relation: readonly Readonly<{ parentContractId: string; contractId: string }>[] }>
export type ReuseHost = {
  signal: AbortSignal
  deadline: number
  now(): number
  /** Rechecks the current app, object, layout, target, original goals and permission. */
  verifyApplicable(variant: Recipe, source: VerifiedSource, signal: AbortSignal): Promise<boolean | 'unknown'>
  /** Must run in the existing P1 guarded session and original budget. */
  execute(variant: Recipe, source: VerifiedSource, signal: AbortSignal): Promise<'completed' | 'stopped' | 'unknown'>
  verifyFinal(signal: AbortSignal): Promise<boolean | 'unknown'>
}

/** A memory hit is a hint until the trusted host independently rechecks it. */
export async function reuseVerifiedRepair(library: ReturnType<typeof createPlanLibrary>, scope: MemoryScope, host: ReuseHost): Promise<{ kind: 'miss' | 'success' | 'pause'; reason: string }> {
  let last = host.now()
  const bounded = async <T>(operation: (signal: AbortSignal) => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> => {
    const current = host.now()
    if (host.signal.aborted || !Number.isFinite(last) || !Number.isFinite(current) || current < last || current >= host.deadline) return { ok: false }
    last = current
    return new Promise(resolve => {
      const controller = new AbortController(); let done = false
      const finish = (result: { ok: true; value: T } | { ok: false }) => { if (done) return; done = true; if (!result.ok) controller.abort(); clearTimeout(timer); host.signal.removeEventListener('abort', abort); resolve(result) }
      const abort = () => finish({ ok: false }); const timer = setTimeout(abort, host.deadline - current)
      host.signal.addEventListener('abort', abort, { once: true })
      if (host.signal.aborted) { abort(); return }
      Promise.resolve().then(() => {
        const time = host.now()
        if (done || host.signal.aborted || !Number.isFinite(time) || time < last || time >= host.deadline) throw new Error('cancelled')
        last = time; return operation(controller.signal)
      }).then(value => {
        const time = host.now()
        if (host.signal.aborted || !Number.isFinite(time) || time < last || time >= host.deadline) abort()
        else { last = time; finish({ ok: true, value }) }
      }, abort)
    })
  }
  const found = await bounded(() => library.findVerifiedRepairs(scope))
  if (!found.ok) return { kind: 'pause', reason: 'memory_unavailable' }
  const list = found.value
  if (list.unavailable) return { kind: 'pause', reason: 'memory_unavailable' }
  if (!list.entries.length) return { kind: 'miss', reason: 'no_matching_variant' }
  if (list.entries.length !== 1) return { kind: 'pause', reason: 'memory_ambiguous' }
  const record = list.entries[0]!
  const source: VerifiedSource = Object.freeze({ selection: Object.freeze({ ...record.variant! }), generation: list.generation, recordId: record.id, scope: Object.freeze({ ...scope }), relation: Object.freeze(record.relation.map(item => Object.freeze({ ...item }))) })
  try {
    const selected = await bounded(signal => library.resolveVerifiedRepair(record.id, scope, list.generation, signal))
    if (!selected.ok) return { kind: 'pause', reason: 'memory_unavailable' }
    const resolved = selected.value
    const applicable = await bounded(signal => host.verifyApplicable(resolved.recipe, source, signal))
    if (!applicable.ok || applicable.value !== true) return { kind: 'pause', reason: 'applicability_unconfirmed' }
    const state = await bounded(() => library.inspectState())
    if (!state.ok || state.value.generation !== list.generation) return { kind: 'pause', reason: 'memory_changed' }
    const current = await bounded(signal => library.checkVerifiedRepair(record.id, scope, list.generation, signal))
    if (!current.ok) return { kind: 'pause', reason: 'memory_changed' }
    const executed = await bounded(signal => host.execute(resolved.recipe, source, signal))
    if (!executed.ok || executed.value !== 'completed') return { kind: 'pause', reason: 'execution_unconfirmed' }
    const final = await bounded(signal => host.verifyFinal(signal))
    if (!final.ok || final.value !== true) return { kind: 'pause', reason: 'final_unconfirmed' }
    return { kind: 'success', reason: 'verified_variant' }
  } catch { return { kind: 'pause', reason: 'memory_or_host_unavailable' } }
}
