import { isDeepStrictEqual } from 'node:util'
import type { Recipe } from './recipes/schema.js'
import { resumePlanFromPermit, type BoundTarget, type PlanObservation, type RunReceipt, type RunReport } from './recipes/runtime.js'
import { buildEquivalentReplan, type EquivalentExitContract } from './recipes/repair/replan.js'
import type { RepairStep } from './recipes/repair/engine.js'
import type { RunPlanInput } from './planTool.js'
import type { createPlanHost } from './planHost.js'
import { createExitPermits, type createRepairLedger } from './repairAuthority.js'
import { repairScopeOf } from './repairSession.js'
import type { EquivalentAuthority } from './equivalentAuthority.js'

type Contract = EquivalentAuthority['contracts'][number]
export async function attemptEquivalentRepair(input: {
  recipe: Recipe; inputs: Record<string, unknown>; request: RunPlanInput; report: RunReport; baseDigest: string
  host: ReturnType<typeof createPlanHost>; ledger: ReturnType<typeof createRepairLedger>; contract: Contract; authorityDigest: string
  authorityCurrent(signal: AbortSignal): Promise<boolean>; sessionId: string; generation: string; isCurrent(): boolean
  setActionGuard(guard: ((observation: PlanObservation, targets: readonly BoundTarget[], signal: AbortSignal, nodeIds: readonly string[]) => Promise<boolean>) | undefined): void
}): Promise<{ outcome: 'success' | 'pause'; reason: string; navigationReceipts: RunReceipt[]; finalVerified: boolean; report?: RunReport }> {
  const { request, report, host, ledger, contract } = input
  const receipts: RunReceipt[] = []
  const stop = (reason: string, continuation?: RunReport) => ({ outcome: 'pause' as const, reason, navigationReceipts: receipts, finalVerified: false, ...(continuation ? { report: continuation } : {}) })
  const settings = request.repair_context
  if (!settings || settings.strict_original || !request.object_scope || report.outcome !== 'pause' || report.reason !== 'target_unknown' || report.nodeId !== contract.entry || report.stack.length !== 1 || report.receipts.some(item => item.delivery !== 'delivered' || item.effect !== 'verified') || !contract.enabled || contract.planDigest !== input.baseDigest || contract.app !== settings.app || contract.intent !== settings.intent || contract.layout !== settings.layout || contract.version !== settings.version || !isDeepStrictEqual(contract.objectScope, request.object_scope) || !isDeepStrictEqual(contract.goals, request.goals)) return stop('equivalence_not_eligible')
  const oldNode = input.recipe.root.nodes[contract.oldExitNode], entryNode = input.recipe.root.nodes[contract.entry]
  if (!oldNode || oldNode.kind !== 'click' || !entryNode || entryNode.kind !== 'click' || contract.region.some(id => report.receipts.some(receipt => receipt.nodeId === id))) return stop('equivalence_boundary_unproven')
  const invalidated = new Set(contract.invalidatedTargets), entryTarget = input.recipe.root.targets[entryNode.target]
  if (!entryTarget || !invalidated.has(entryNode.target) || entryTarget.within.role !== contract.oldArea.role || entryTarget.within.automationId !== contract.oldArea.automationId) return stop('equivalence_boundary_unproven')
  for (const [id, target] of Object.entries(input.recipe.root.targets)) {
    if (target.within.role === contract.oldArea.role && target.within.automationId === contract.oldArea.automationId && !invalidated.has(id)) return stop('equivalence_dependencies_unproven')
  }
  const action = repairScopeOf(contract.navigation), effect = repairScopeOf(contract.navigationEffect), oldArea = repairScopeOf(contract.oldArea), newPage = repairScopeOf(contract.newPage), newExit = repairScopeOf(contract.newExit)
  if (!action || !effect || !oldArea || !newPage || !newExit || !request.allowed_targets.some(item => isDeepStrictEqual(item, action))) return stop('equivalence_scope_unproven')
  const step: RepairStep = { target: contract.navigation, contractId: contract.id, effectTarget: contract.navigationEffect, effect: { target: 'effect', field: 'expanded', equals: { literal: true } } }
  const equivalence: EquivalentExitContract = { contractId: contract.id, objectScopeContractId: contract.id, goalContractId: contract.id, forbiddenEffectsContractId: contract.id, entry: contract.entry, region: contract.region, continuation: contract.continuation, oldExitNode: contract.oldExitNode, oldExitEffect: oldNode.effect, invalidatedTargets: contract.invalidatedTargets, replacementTarget: contract.newExit, replacementCondition: { target: 'exit', field: 'exists', equals: { literal: true } } }
  const variant = buildEquivalentReplan(input.recipe, [step], equivalence, true)
  if (!variant) return stop('equivalence_dependencies_unproven')
  const active = () => input.isCurrent() && ledger.active() && !host.signal.aborted
  const context = (observation: PlanObservation) => !!observation.scopeId && Object.values(contract.context).every(marker => { const scope = repairScopeOf(marker); return !!scope && host.readScope(observation, scope, 'exists') === true })
  const evidence = (observation: PlanObservation, after: boolean) => context(observation) && host.readScope(observation, oldArea, 'exists') === false && host.readScope(observation, newPage, 'exists') === true && host.readScope(observation, effect, 'expanded') === after && host.readScope(observation, newExit, 'exists') === after
  const signal = host.signal
  if (!active() || !await input.authorityCurrent(signal)) return stop('equivalence_authority_changed')
  const before = await host.observe(signal)
  if (before.kind !== 'observed' || !evidence(before.observation, false)) return stop('equivalence_evidence_unconfirmed')
  const bound = await host.bindScope(action, signal)
  if (!bound || !active()) return stop('equivalence_target_unconfirmed')
  const scopeId = before.observation.scopeId
  input.setActionGuard(async (observation, targets, guardSignal) => {
    if (!active() || observation.scopeId !== scopeId || !await input.authorityCurrent(guardSignal) || !evidence(observation, false)) return false
    const rebound = await host.bindScope(action, guardSignal)
    return !!rebound && targets.length === 1 && targets[0]!.ref === rebound.ref && active()
  })
  let result: Awaited<ReturnType<typeof host.guardedCall>> | undefined, progress: unknown
  const controller = new AbortController(), combined = AbortSignal.any([signal, controller.signal])
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const remaining = Math.max(0, ledger.deadline - host.now())
    const operation = host.guardedCall({ name: 'computer_batch', args: { observation_id: bound.observationId, steps: [{ action: 'click', target: { kind: 'ref', ref: bound.ref, observation_id: bound.observationId } }] }, nodeIds: [contract.entry], signal: combined, deadline: ledger.deadline, reportDelivery: value => { progress = value } }).catch(() => undefined)
    result = await Promise.race([operation, new Promise<undefined>(resolve => { timer = setTimeout(() => { controller.abort(); resolve(undefined) }, remaining) })])
  } finally { if (timer) clearTimeout(timer); controller.abort(); input.setActionGuard(undefined) }
  if (!result && !progress) { receipts.push({ nodeId: `equivalent:${contract.id}`, actionIndex: 0, delivery: 'unknown', effect: 'not_verified' }); return stop('navigation_unknown') }
  if (result?.kind === 'stopped' && !progress) { receipts.push({ nodeId: `equivalent:${contract.id}`, actionIndex: 0, delivery: result.delivery, effect: 'not_verified' }); return stop(result.reason) }
  const body = (result?.kind === 'allowed' ? result.result : progress) as { ok?: boolean; receipts?: Array<{ index?: number; delivery?: string }> }
  const receiptDelivery = body?.receipts?.[0]?.index === 0 ? body.receipts[0].delivery : undefined
  const delivery = receiptDelivery === 'delivered' ? 'delivered' as const : receiptDelivery === 'not_sent' ? 'not_sent' as const : 'unknown' as const
  receipts.push({ nodeId: `equivalent:${contract.id}`, actionIndex: 0, delivery, effect: 'not_verified' })
  if (delivery !== 'delivered' || body?.ok !== true || !result) return stop('navigation_unconfirmed')
  const after = await host.observe(signal)
  if (after.kind !== 'observed' || after.observation.scopeId !== scopeId || !evidence(after.observation, true) || !await input.authorityCurrent(signal) || !active()) return stop('equivalent_exit_unconfirmed')
  receipts[0] = { ...receipts[0]!, effect: 'verified' }
  const permits = createExitPermits(ledger)
  const token = permits.issue({ sessionId: input.sessionId, generation: input.generation, windowId: host.windowId, observationId: after.observation.observationId, scopeId: scopeId!, contractDigest: input.authorityDigest, exitId: contract.id })
  if (!token || !permits.bind(token, contract.continuation, variant, input.inputs)) { permits.clear(); return stop('equivalence_permit_unavailable') }
  let resumed: RunReport
  let firstContinuation = true
  input.setActionGuard(async (observation, _targets, guardSignal) => {
    if (!active() || observation.scopeId !== scopeId || !await input.authorityCurrent(guardSignal) || !context(observation) || host.readScope(observation, oldArea, 'exists') !== false || host.readScope(observation, newPage, 'exists') !== true) return false
    if (firstContinuation && host.readScope(observation, newExit, 'exists') !== true) return false
    firstContinuation = false
    return active()
  })
  try {
    resumed = await resumePlanFromPermit(variant, input.inputs, { ...host, sharedDeadline: ledger.deadline, consumeContinuation: async (candidate, recipe, inputs, innerSignal) => permits.consume(candidate, recipe, inputs, innerSignal, async fact => {
    if (!active() || fact.sessionId !== input.sessionId || fact.generation !== input.generation || fact.windowId !== host.windowId || fact.contractDigest !== input.authorityDigest || fact.exitId !== contract.id || !await input.authorityCurrent(innerSignal)) return false
    const observed = await host.observe(innerSignal)
    return observed.kind === 'observed' && observed.observation.scopeId === fact.scopeId && evidence(observed.observation, true)
  }) }, token)
  } finally { input.setActionGuard(undefined) }
  permits.clear()
  if (resumed.outcome !== 'success') return stop('continuation_stopped', resumed)
  const final = await host.observe(signal)
  if (final.kind !== 'observed' || !active() || await host.verifyGoal(final.observation, resumed.outputs, signal) !== true) return stop('final_unconfirmed', resumed)
  return { outcome: 'success', reason: 'final_confirmed', navigationReceipts: receipts, finalVerified: true, report: resumed }
}
