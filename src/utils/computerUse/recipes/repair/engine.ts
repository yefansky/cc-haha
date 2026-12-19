import type { Recipe } from '../schema.js'
import type { PlanObservation } from '../runtime.js'
import { discoverCandidates, type Candidate, type Locator, type SemanticEvidence } from './discover.js'
import { object } from '../snapshot.js'
import { buildRepairVariant, repairSegment } from './variant.js'
import { validateRecipe } from '../validate.js'
import { buildEquivalentReplan, type EquivalentExitContract } from './replan.js'

export type RepairStep = { target: Locator; contractId: string; effectTarget: Locator; effect: SemanticEvidence['effect'] }
export type RepairResult = { kind: 'ready'; variant: Recipe; steps: RepairStep[]; exitToken: string; nextNode: string } | { kind: 'stopped'; reason: string; steps: RepairStep[]; delivery: 'none' | 'not_sent' | 'delivered' | 'unknown' }
/** The host owns original authorization, shared deadline/action ledger and independent goals. */
export type RepairHost = {
  readonly signal: AbortSignal
  readonly windowId: string
  readonly candidateRoles: readonly string[]
  readonly deadline: number
  now(): number
  observe(signal: AbortSignal): Promise<PlanObservation>
  classify(target: Locator, signal: AbortSignal): Promise<SemanticEvidence | undefined>
  /** Resolves only host-registered, independently verified equivalence, never plan-provided claims. */
  resolveEquivalentContract?(original: Recipe, failedNode: string, signal: AbortSignal): Promise<EquivalentExitContract | undefined>
  chooseCandidate?(candidates: readonly Candidate[], signal: AbortSignal): Promise<{ contractId: string; evidence: 'reachable_exit' | 'verified_experience' } | undefined>
  goalState(observation: PlanObservation, signal: AbortSignal): Promise<{ kind: 'confirmed'; exitToken: string } | { kind: 'not_yet' | 'unknown' }>
  /** Must use original guarded P1 session, atomically debit its shared ledger and verify the effect. */
  navigate(candidate: Candidate, signal: AbortSignal): Promise<{ delivery: 'not_sent' | 'delivered' | 'unknown'; effect: 'verified' | 'not_verified' }>
  /** Independently check original goal, forbidden effects, continuation and remaining budget. */
  approveVariant(variant: Recipe, signal: AbortSignal): Promise<boolean>
}

export async function repairFromCurrent(host: RepairHost, options: { original: Recipe; failedNode: string; throughNode?: string; equivalentRegion?: boolean; confirmedPrefix: readonly string[]; strictOriginal: boolean; priorDelivery: 'confirmed' | 'not_sent' | 'unknown'; permission: 'allowed' | 'denied' | 'unknown'; maxNavigations?: number }): Promise<RepairResult> {
  const steps: RepairStep[] = []; let delivery: 'none' | 'not_sent' | 'delivered' | 'unknown' = 'none'
  const stop = (reason: string): RepairResult => ({ kind: 'stopped', reason, steps: [...steps], delivery })
  const max = options.maxNavigations ?? 4
  if (options.strictOriginal) return stop('strict_original')
  if (options.priorDelivery === 'unknown') return stop('prior_delivery_unknown')
  if (options.permission !== 'allowed') return stop('permission_unavailable')
  const original = validateRecipe(options.original)
  const segment = original.ok && !options.equivalentRegion ? repairSegment(original.recipe, options.failedNode, options.throughNode) : undefined
  if (!original.ok || (!options.equivalentRegion && (!segment || segment.some(id => options.confirmedPrefix.includes(id))))) return stop('invalid_repair_boundary')
  if (!Number.isInteger(max) || max < 0 || max > 4) return stop('invalid_limit')
  let lastTime = host.now()
  if (!Number.isFinite(lastTime)) return stop('clock_invalid')
  const now = () => { const value = host.now(); if (!Number.isFinite(value) || value < lastTime) return NaN; lastTime = value; return value }
  const bounded = async <T>(fn: (signal: AbortSignal) => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> => {
    const remaining = host.deadline - now()
    if (host.signal.aborted || !Number.isFinite(remaining) || remaining <= 0) return { ok: false }
    return new Promise(resolve => {
      const controller = new AbortController(); let done = false
      const finish = (value: { ok: true; value: T } | { ok: false }) => { if (done) return; done = true; if (!value.ok) controller.abort(); clearTimeout(timer); host.signal.removeEventListener('abort', abort); resolve(value) }
      const abort = () => finish({ ok: false })
      const timer = setTimeout(abort, remaining)
      host.signal.addEventListener('abort', abort, { once: true })
      if (host.signal.aborted) { abort(); return }
      Promise.resolve().then(() => {
        const current = now()
        if (done || host.signal.aborted || !Number.isFinite(current) || current >= host.deadline) throw new Error('cancelled')
        return fn(controller.signal)
      }).then(value => {
        const current = now()
        if (host.signal.aborted || !Number.isFinite(current) || current >= host.deadline) abort()
        else finish({ ok: true, value })
      }, abort)
    })
  }
  let equivalent: EquivalentExitContract | undefined
  if (options.equivalentRegion) {
    if (!host.resolveEquivalentContract) return stop('equivalence_unavailable')
    const resolved = await bounded(signal => host.resolveEquivalentContract!(original.recipe, options.failedNode, signal))
    if (!resolved.ok || !resolved.value || resolved.value.entry !== options.failedNode || !Array.isArray(resolved.value.region) || resolved.value.region.some(id => options.confirmedPrefix.includes(id))) return stop('equivalence_unavailable')
    equivalent = resolved.value
  }
  const build = (list: readonly RepairStep[]) => equivalent ? buildEquivalentReplan(original.recipe, list, equivalent, true) : buildRepairVariant(original.recipe, options.failedNode, list, options.throughNode)
  const visited = new Set<string>()
  for (let n = 0; n <= max; n++) {
    const observation = await bounded(signal => host.observe(signal))
    if (!observation.ok) return stop('observation_unavailable')
    const snap = object(observation.value.snapshot)
    if (observation.value.focus !== 'confirmed' || observation.value.windowId !== host.windowId || object(snap?.window)?.id !== host.windowId || snap?.complete !== true || !object(snap.tree)) return stop('observation_unavailable')
    const goal = await bounded(signal => host.goalState(observation.value, signal))
    if (!goal.ok || goal.value.kind === 'unknown') return stop('goal_unknown')
    if (goal.value.kind === 'confirmed') {
      if (!steps.length) return stop('already_satisfied')
      if (typeof goal.value.exitToken !== 'string' || !goal.value.exitToken || goal.value.exitToken.length > 256) return stop('goal_unknown')
      let variant: Recipe | undefined
      try { variant = build(steps) } catch { return stop('invalid_variant') }
      if (!variant) return stop('invalid_variant')
      const approved = await bounded(signal => host.approveVariant(variant, signal))
      if (!approved.ok || !approved.value) return stop('variant_unapproved')
      const tail = original.recipe.root.nodes[options.throughNode ?? options.failedNode]
      const nextNode = equivalent ? equivalent.continuation : tail?.kind === 'click' ? tail.next : undefined
      if (!nextNode) return stop('invalid_repair_boundary')
      return { kind: 'ready', variant, steps: [...steps], exitToken: goal.value.exitToken, nextNode }
    }
    if (n === max) return stop('navigation_limit')
    const found = await discoverCandidates(observation.value, (target, signal) => host.classify(target, signal), { signal: host.signal, deadline: host.deadline, now, allowedRoles: host.candidateRoles })
    if (found.kind !== 'ready') return stop(found.reason)
    const navigation = found.candidates.filter(candidate => candidate.semantic.kind === 'reversible_navigation')
    if (!navigation.length) return stop('no_safe_navigation')
    let candidate = navigation[0]!
    if (navigation.length > 1) {
      if (!host.chooseCandidate) return stop('candidate_ambiguity')
      const choice = await bounded(signal => host.chooseCandidate!(Object.freeze([...navigation]), signal))
      if (!choice.ok || !choice.value || !['reachable_exit', 'verified_experience'].includes(choice.value.evidence)) return stop('candidate_ambiguity')
      const matching = navigation.filter(item => item.semantic.contractId === choice.value!.contractId)
      if (matching.length !== 1) return stop('candidate_ambiguity')
      candidate = matching[0]!
    }
    const identity = JSON.stringify([candidate.target, candidate.semantic.contractId])
    if (visited.has(identity)) return stop('navigation_cycle')
    visited.add(identity)
    const nextStep = { target: candidate.target, contractId: candidate.semantic.contractId, effectTarget: candidate.semantic.effectTarget, effect: candidate.semantic.effect }
    let syntacticallySafe = false
    try { syntacticallySafe = !!build([...steps, nextStep]) } catch { /* Malformed semantic contracts fail closed. */ }
    if (!syntacticallySafe) return stop('invalid_candidate')
    // Once handed to the host, interruption leaves delivery unknown unless the host returns evidence in time.
    delivery = 'unknown'
    const action = await bounded(signal => host.navigate(candidate, signal))
    if (!action.ok) return stop('delivery_unknown')
    delivery = action.value.delivery
    if (delivery !== 'delivered' || action.value.effect !== 'verified') return stop('navigation_unconfirmed')
    steps.push(nextStep)
  }
  return stop('navigation_limit')
}
