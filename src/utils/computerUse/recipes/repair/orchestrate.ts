import type { Recipe } from '../schema.js'
import { repairFromCurrent, type RepairHost, type RepairStep } from './engine.js'

export type RepairOptions = Parameters<typeof repairFromCurrent>[1] & { learning: boolean }
export type ContinuationHost = RepairHost & {
  /** Rebind the independently confirmed exit and resume after the replaced segment under the SAME ledger. */
  resumeFromVerifiedExit(variant: Recipe, nextNode: string, exitToken: string, signal: AbortSignal): Promise<'completed' | 'stopped' | 'unknown'>
  /** Must independently read the original user goal, not trust the candidate or its receipt. */
  verifyFinal(signal: AbortSignal): Promise<boolean | 'unknown'>
  /** Trusted local persistence; never transfers authority or raw observations. */
  recordOutcome(outcome: { status: 'verified' | 'failed'; contracts: string[]; variant?: Recipe }, signal: AbortSignal): Promise<void>
}
export type ContinuationResult = { outcome: 'success' | 'pause'; reason: string; learned: boolean; learningStatus: 'recorded' | 'disabled' | 'not_saved' | 'unknown'; variant?: Recipe }

/** Usable only with a trusted session host; it never resets time or dispatches itself. */
export async function repairAndContinue(host: ContinuationHost, options: RepairOptions): Promise<ContinuationResult> {
  let last = host.now()
  const now = () => { const value = host.now(); if (!Number.isFinite(last) || !Number.isFinite(value) || value < last) return NaN; last = value; return value }
  const bounded = async <T>(operation: (signal: AbortSignal) => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> => {
    const current = now()
    if (!Number.isFinite(current) || current >= host.deadline || host.signal.aborted) return { ok: false }
    return new Promise(resolve => {
      const controller = new AbortController(); let done = false
      const finish = (result: { ok: true; value: T } | { ok: false }) => { if (done) return; done = true; if (!result.ok) controller.abort(); clearTimeout(timer); host.signal.removeEventListener('abort', abort); resolve(result) }
      const abort = () => finish({ ok: false })
      const timer = setTimeout(abort, host.deadline - current)
      host.signal.addEventListener('abort', abort, { once: true })
      if (host.signal.aborted) { abort(); return }
      Promise.resolve().then(() => {
        const time = now()
        if (done || host.signal.aborted || !Number.isFinite(time) || time >= host.deadline) throw new Error('cancelled')
        return operation(controller.signal)
      }).then(value => {
        const time = now()
        if (host.signal.aborted || !Number.isFinite(time) || time >= host.deadline) abort()
        else finish({ ok: true, value })
      }, abort)
    })
  }
  const stable = (step: RepairStep) => !!step.target.automationId && !!step.target.within.automationId && !!step.effectTarget.automationId && !!step.effectTarget.within.automationId
  const remember = async (status: 'verified' | 'failed', steps: readonly RepairStep[], variant?: Recipe) => {
    if (!options.learning) return 'disabled' as const
    if (status === 'verified' && (!variant || !steps.every(stable))) return 'not_saved' as const
    const stored = await bounded(signal => host.recordOutcome({ status, contracts: steps.map(step => step.contractId), ...(status === 'verified' ? { variant } : {}) }, signal))
    return stored.ok ? 'recorded' as const : 'unknown' as const
  }
  const repaired = await repairFromCurrent({ ...host, now }, options)
  if (repaired.kind !== 'ready') {
    const learningStatus = await remember('failed', repaired.steps)
    return { outcome: 'pause', reason: repaired.reason, learned: learningStatus === 'recorded', learningStatus }
  }
  const resumed = await bounded(signal => host.resumeFromVerifiedExit(repaired.variant, repaired.nextNode, repaired.exitToken, signal))
  if (!resumed.ok || resumed.value !== 'completed') {
    const learningStatus = await remember('failed', repaired.steps)
    return { outcome: 'pause', reason: resumed.ok ? 'continuation_stopped' : 'continuation_unknown', learned: learningStatus === 'recorded', learningStatus, variant: repaired.variant }
  }
  const verified = await bounded(signal => host.verifyFinal(signal))
  if (!verified.ok || verified.value !== true) {
    const learningStatus = await remember('failed', repaired.steps)
    return { outcome: 'pause', reason: 'final_unconfirmed', learned: learningStatus === 'recorded', learningStatus, variant: repaired.variant }
  }
  const learningStatus = await remember('verified', repaired.steps, repaired.variant)
  return { outcome: 'success', reason: 'final_confirmed', learned: learningStatus === 'recorded', learningStatus, variant: repaired.variant }
}
