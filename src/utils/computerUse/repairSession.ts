import type { Recipe } from './recipes/schema.js'
import { runPlan, resumePlanFromPermit, type BoundTarget, type PlanObservation, type RunReceipt, type RunReport } from './recipes/runtime.js'
import { repairAndContinue } from './recipes/repair/orchestrate.js'
import { buildRepairVariant } from './recipes/repair/variant.js'
import { reuseVerifiedRepair, type VerifiedSource } from './recipes/repair/memory.js'
import type { createPlanLibrary } from './recipes/library/index.js'
import type { Locator } from './recipes/repair/discover.js'
import type { RepairStep } from './recipes/repair/engine.js'
import type { RunPlanInput } from './planTool.js'
import type { createPlanHost } from './planHost.js'
import { createExitPermits, type createRepairLedger, type RepairAuthority } from './repairAuthority.js'

type Contract = RepairAuthority['contracts'][number]
type Scope = RunPlanInput['allowed_targets'][number]
export const repairScopeOf = (target: Locator): Scope | undefined => {
  if (!target.automationId || !target.within.automationId) return undefined
  return { within: { role: target.within.role, automation_id: target.within.automationId }, target: { role: target.role, automation_id: target.automationId } }
}
const scopeOf = repairScopeOf
const key = (value: unknown) => JSON.stringify(value)

/** Host-only adapter. All contracts and facts originate outside the recipe. */
export async function attemptRepair(input: {
  recipe: Recipe; inputs: Record<string, unknown>; report: RunReport; request: RunPlanInput
  host: ReturnType<typeof createPlanHost>; ledger: ReturnType<typeof createRepairLedger>
  authority: RepairAuthority; authorityDigest: string; authorityCurrent: (signal: AbortSignal) => Promise<boolean>
  sessionId: string; generation: string; isCurrent: () => boolean
  setActionGuard: (guard: ((observation: PlanObservation, targets: readonly BoundTarget[], signal: AbortSignal, nodeIds: readonly string[]) => Promise<boolean>) | undefined) => void
  persist?: (outcome: { status: 'verified' | 'failed'; contracts: string[]; variant?: Recipe }, signal: AbortSignal) => Promise<void>
}): Promise<{ outcome: 'success' | 'pause'; reason: string; navigationReceipts?: RunReceipt[]; finalVerified?: boolean; learningStatus?: string; report?: RunReport }> {
  const { recipe, report, request, host, ledger } = input
  const settings = request.repair_context
  if (!settings || settings.strict_original || report.outcome !== 'pause' || report.reason !== 'target_missing' || !report.nodeId || !request.object_scope || report.stack.length !== 1 || report.receipts.some(receipt => receipt.delivery !== 'delivered' || receipt.effect !== 'verified')) return { outcome: 'pause', reason: 'repair_not_eligible' }
  const failedNode = report.nodeId, original = recipe.root.nodes[failedNode]
  if (!original || original.kind !== 'click' || !('equals' in original.effect) || !('literal' in original.effect.equals) || original.effect.equals.literal !== true) return { outcome: 'pause', reason: 'repair_exit_not_proven' }
  const originalExit = recipe.root.targets[original.effect.target]
  const originalScope = originalExit && scopeOf(originalExit)
  if (!originalScope) return { outcome: 'pause', reason: 'repair_exit_not_proven' }
  const matchesContext = input.authority.contracts.filter(contract => contract.app === settings.app && contract.intent === settings.intent && contract.layout === settings.layout && contract.version === settings.version)
  const contracts = matchesContext.filter(contract => {
    const scope = scopeOf(contract.target), exit = scopeOf(contract.exit.target)
    return !!scope && !!exit && request.allowed_targets.some(allowed => key(allowed) === key(scope)) && key(exit) === key(originalScope) && contract.exit.field === original.effect.field
  })
  if (!contracts.length) return { outcome: 'pause', reason: 'repair_contract_unavailable' }
  const permits = createExitPermits(ledger), steps: RepairStep[] = [], navigationReceipts: RunReceipt[] = []
  let lastObservation: PlanObservation | undefined, activeContract: Contract | undefined, exitToken: string | undefined, resumed: RunReport | undefined
  const contextConfirmed = (observation: PlanObservation, contract: Contract) => !!observation.scopeId && ['app', 'layout', 'version'].every(name => {
    const selector = scopeOf(contract.context[name as 'app' | 'layout' | 'version'])
    return !!selector && host.readScope(observation, selector, 'exists') === true
  })
  const current = () => input.isCurrent() && ledger.active() && !host.signal.aborted
  const observe = async (signal: AbortSignal) => {
    const result = await host.observe(signal)
    if (result.kind !== 'observed' || !current()) throw new Error('Observation unavailable')
    lastObservation = result.observation
    return result.observation
  }
  const repairHost = {
    signal: host.signal, windowId: host.windowId, deadline: ledger.deadline, now: host.now,
    candidateRoles: [...new Set(contracts.map(contract => contract.target.role))],
    observe,
    async classify(target: Locator, signal: AbortSignal) {
      if (!lastObservation || signal.aborted || !current()) return undefined
      const selected = contracts.filter(contract => key(scopeOf(contract.target)) === key(scopeOf(target)) && contextConfirmed(lastObservation!, contract))
      if (selected.length !== 1) return undefined
      const contract = selected[0]!, effectScope = scopeOf(contract.effect.target)
      const exitScope = scopeOf(contract.exit.target)
      // A pre-existing state cannot prove this navigation caused a change.
      if (!effectScope || !exitScope || contract.effect.field !== 'expanded' || host.readScope(lastObservation, effectScope, contract.effect.field) !== false || host.readScope(lastObservation, exitScope, contract.exit.field) !== false) return undefined
      return { kind: 'reversible_navigation' as const, contractId: contract.id, effectTarget: contract.effect.target, effect: { target: 'effect', field: contract.effect.field, equals: { literal: true as const } } }
    },
    async goalState(observation: PlanObservation, signal: AbortSignal) {
      if (!activeContract) return { kind: 'not_yet' as const }
      if (signal.aborted || !current() || !contextConfirmed(observation, activeContract)) return { kind: 'unknown' as const }
      const exit = scopeOf(activeContract.exit.target)
      if (!exit || host.readScope(observation, exit, activeContract.exit.field) !== true) return { kind: 'not_yet' as const }
      if (!await input.authorityCurrent(signal) || !current() || !observation.scopeId) return { kind: 'unknown' as const }
      exitToken = permits.issue({ sessionId: input.sessionId, generation: input.generation, windowId: host.windowId, observationId: observation.observationId, scopeId: observation.scopeId, contractDigest: input.authorityDigest, exitId: activeContract.id })
      return exitToken ? { kind: 'confirmed' as const, exitToken } : { kind: 'unknown' as const }
    },
    async navigate(candidate: { target: Locator; semantic: { contractId: string } }, signal: AbortSignal) {
      const receiptIndex = navigationReceipts.push({ nodeId: `repair:${candidate.semantic.contractId}`, actionIndex: 0, delivery: 'unknown', effect: 'not_verified' }) - 1
      const finish = (delivery: 'not_sent' | 'delivered' | 'unknown', effect: 'verified' | 'not_verified') => {
        navigationReceipts[receiptIndex] = { nodeId: `repair:${candidate.semantic.contractId}`, actionIndex: 0, delivery, effect }
        return { delivery, effect }
      }
      const contract = contracts.find(item => item.id === candidate.semantic.contractId && key(scopeOf(item.target)) === key(scopeOf(candidate.target)))
      if (!contract || !lastObservation || !contextConfirmed(lastObservation, contract) || !await input.authorityCurrent(signal) || !current()) return finish('not_sent', 'not_verified')
      const action = scopeOf(contract.target), effect = scopeOf(contract.effect.target)
      if (!action || !effect || contract.effect.field !== 'expanded' || host.readScope(lastObservation, effect, 'expanded') !== false) return finish('not_sent', 'not_verified')
      const bound = await host.bindScope(action, signal)
      if (!bound || !current()) return finish('not_sent', 'not_verified')
      const originalScope = lastObservation.scopeId
      input.setActionGuard(async (observation, targets, guardSignal) => {
        if (!originalScope || observation.scopeId !== originalScope || !current() || !await input.authorityCurrent(guardSignal) || !contextConfirmed(observation, contract)) return false
        const exit = scopeOf(contract.exit.target), rebound = await host.bindScope(action, guardSignal)
        return !!exit && !!rebound && targets.length === 1 && targets[0]!.ref === rebound.ref && host.readScope(observation, effect, 'expanded') === false && host.readScope(observation, exit, contract.exit.field) === false && current()
      })
      let result: Awaited<ReturnType<typeof host.guardedCall>> | undefined
      try { result = await host.guardedCall({ name: 'computer_batch', args: { observation_id: bound.observationId, steps: [{ action: 'click', target: { kind: 'ref', ref: bound.ref, observation_id: bound.observationId } }] }, nodeIds: [failedNode], signal, deadline: ledger.deadline, reportDelivery: value => { const body = value as { receipts?: Array<{ index?: number; delivery?: string }> }; const receipt = body?.receipts?.[0]; if (receipt?.index === 0 && (receipt.delivery === 'delivered' || receipt.delivery === 'not_sent')) navigationReceipts[receiptIndex] = { nodeId: `repair:${candidate.semantic.contractId}`, actionIndex: 0, delivery: receipt.delivery, effect: 'not_verified' } } }).catch(() => undefined) }
      finally { input.setActionGuard(undefined) }
      if (!result) return finish('unknown', 'not_verified')
      if (result.kind !== 'allowed') return finish(result.delivery, 'not_verified')
      const body = result.result as { ok?: boolean; receipts?: Array<{ index?: number; delivery?: string }> }
      const delivery = body.receipts?.[0]?.index === 0 && body.receipts[0].delivery === 'delivered' ? 'delivered' as const : 'unknown' as const
      if (delivery !== 'delivered' || body.ok !== true) return finish(delivery, 'not_verified')
      const after = await observe(signal).catch(() => undefined)
      if (!after || !contextConfirmed(after, contract) || host.readScope(after, effect, 'expanded') !== true) return finish(delivery, 'not_verified')
      activeContract = contract
      steps.push({ target: contract.target, contractId: contract.id, effectTarget: contract.effect.target, effect: { target: 'effect', field: 'expanded', equals: { literal: true } } })
      return finish(delivery, 'verified')
    },
    async approveVariant(variant: Recipe, signal: AbortSignal) {
      if (!exitToken || signal.aborted || !current() || !await input.authorityCurrent(signal)) return false
      const expected = buildRepairVariant(recipe, failedNode, steps)
      return !!expected && key(expected) === key(variant) && permits.bind(exitToken, original.next, variant, input.inputs)
    },
    async resumeFromVerifiedExit(variant: Recipe, nextNode: string, token: string, signal: AbortSignal) {
      if (nextNode !== original.next || signal.aborted || !activeContract) return 'stopped' as const
      resumed = await resumePlanFromPermit(variant, input.inputs, { ...host, sharedDeadline: ledger.deadline,
        consumeContinuation: async (candidate, checkedRecipe, checkedInputs, innerSignal) => permits.consume(candidate, checkedRecipe, checkedInputs, innerSignal, async fact => {
          if (!current() || fact.sessionId !== input.sessionId || fact.generation !== input.generation || fact.windowId !== host.windowId || fact.contractDigest !== input.authorityDigest || fact.exitId !== activeContract!.id || !await input.authorityCurrent(innerSignal)) return false
          const observation = await observe(innerSignal), exit = scopeOf(activeContract!.exit.target)
          return !!exit && observation.scopeId === fact.scopeId && contextConfirmed(observation, activeContract!) && host.readScope(observation, exit, activeContract!.exit.field) === true
        }),
      }, token)
      return resumed.outcome === 'success' ? 'completed' as const : 'stopped' as const
    },
    async verifyFinal(signal: AbortSignal) {
      if (!resumed || !current()) return 'unknown' as const
      const observation = await observe(signal)
      return host.verifyGoal(observation, resumed.outputs, signal)
    },
    async recordOutcome(outcome: { status: 'verified' | 'failed'; contracts: string[]; variant?: Recipe }, signal: AbortSignal) {
      if (!input.persist) throw new Error('Learning unavailable')
      await input.persist(outcome, signal)
    },
  }
  const result = await repairAndContinue(repairHost, { original: recipe, failedNode, confirmedPrefix: report.receipts.map(receipt => receipt.nodeId), strictOriginal: false, priorDelivery: 'not_sent', permission: 'allowed', learning: !!input.persist })
  permits.clear()
  return { outcome: result.outcome, reason: result.reason, navigationReceipts: [...navigationReceipts], finalVerified: result.outcome === 'success', learningStatus: result.learningStatus, ...(resumed ? { report: resumed } : {}) }
}

/** Reuse only a verified variant reconstructed from its trusted ordered contract chain. */
export async function attemptRepairReuse(input: {
  recipe: Recipe; inputs: Record<string, unknown>; request: RunPlanInput; baseDigest: string
  host: ReturnType<typeof createPlanHost>; ledger: ReturnType<typeof createRepairLedger>; library: ReturnType<typeof createPlanLibrary>
  authority: RepairAuthority; authorityCurrent: (signal: AbortSignal) => Promise<boolean>; isCurrent: () => boolean
  setActionGuard: (guard: ((observation: PlanObservation, targets: readonly BoundTarget[], signal: AbortSignal, nodeIds: readonly string[]) => Promise<boolean>) | undefined) => void
  setMemorySource: (source: VerifiedSource | undefined) => void
}): Promise<{ kind: 'miss' | 'success' | 'pause'; reason: string; report?: RunReport }> {
  const settings = input.request.repair_context
  if (!settings || settings.strict_original || !input.authority.learning || !input.request.object_scope) return { kind: 'miss', reason: 'reuse_disabled' }
  const { host, ledger } = input
  let matched: Contract[] = [], navigationIds: string[] = [], runReport: RunReport | undefined
  const same = (a: unknown, b: unknown) => key(a) === key(b)
  const contexts = (observation: PlanObservation, contract: Contract) => !!observation.scopeId && ['app', 'layout', 'version'].every(name => {
    const selector = scopeOf(contract.context[name as 'app' | 'layout' | 'version'])
    return !!selector && host.readScope(observation, selector, 'exists') === true
  })
  const active = () => input.isCurrent() && ledger.active() && !host.signal.aborted
  try {
    const result = await reuseVerifiedRepair(input.library, { app: settings.app, intent: settings.intent, layout: settings.layout, version: settings.version, baseDigest: input.baseDigest }, {
      signal: host.signal, deadline: ledger.deadline, now: host.now,
      async verifyApplicable(variant, source, signal) {
        if (!active() || !await input.authorityCurrent(signal) || !source.relation.length) return false
        const seen = new Set<string>()
        const contracts: Contract[] = []
        for (const [index, item] of source.relation.entries()) {
          if (item.parentContractId !== (index ? source.relation[index - 1]!.contractId : 'root') || seen.has(item.contractId)) return false
          seen.add(item.contractId)
          const found = input.authority.contracts.filter(contract => contract.id === item.contractId && contract.app === settings.app && contract.intent === settings.intent && contract.layout === settings.layout && contract.version === settings.version && contract.effect.field === 'expanded')
          if (found.length !== 1) return false
          const contract = found[0]!, action = scopeOf(contract.target)
          if (!action || !input.request.allowed_targets.some(item => same(item, action))) return false
          contracts.push(contract)
        }
        const steps: RepairStep[] = contracts.map(contract => ({ target: contract.target, contractId: contract.id, effectTarget: contract.effect.target, effect: { target: 'effect', field: 'expanded', equals: { literal: true } } }))
        const candidates: string[] = []
        for (const [id, node] of Object.entries(input.recipe.root.nodes)) {
          if (node.kind !== 'click' || !('equals' in node.effect) || !('literal' in node.effect.equals) || node.effect.equals.literal !== true) continue
          const originalExit = input.recipe.root.targets[node.effect.target]
          if (!originalExit || contracts.some(contract => node.effect.field !== contract.exit.field || !same(scopeOf(originalExit), scopeOf(contract.exit.target)))) continue
          const expected = buildRepairVariant(input.recipe, id, steps)
          if (expected && same(expected, variant)) candidates.push(id)
        }
        if (candidates.length !== 1) return false
        const ids: string[] = []; let cursor = candidates[0]!
        for (const _ of contracts) {
          const node = variant.root.nodes[cursor]
          if (!node || node.kind !== 'click' || ids.includes(cursor)) return false
          ids.push(cursor); cursor = node.next
        }
        const observed = await host.observe(signal)
        if (observed.kind !== 'observed' || contracts.some(contract => !contexts(observed.observation, contract))) return false
        matched = contracts; navigationIds = ids
        return active()
      },
      async execute(variant, source, signal) {
        if (!matched.length || !active()) return 'stopped' as const
        input.setMemorySource(source)
        let next = 0, pending: Contract | undefined
        input.setActionGuard(async (observation, targets, guardSignal, nodeIds) => {
          if (!active() || !await input.authorityCurrent(guardSignal) || matched.some(contract => !contexts(observation, contract))) return false
          if (pending) {
            const effect = scopeOf(pending.effect.target)
            if (!effect || host.readScope(observation, effect, 'expanded') !== true) return false
            pending = undefined
          }
          const navigation = nodeIds.filter(id => navigationIds.includes(id))
          if (!navigation.length) return true
          if (navigation.length !== 1 || nodeIds.length !== 1 || navigation[0] !== navigationIds[next]) return false
          const contract = matched[next]!, action = scopeOf(contract.target), effect = scopeOf(contract.effect.target), exit = scopeOf(contract.exit.target)
          if (!action || !effect || !exit || host.readScope(observation, effect, 'expanded') !== false || host.readScope(observation, exit, contract.exit.field) !== false) return false
          const bound = await host.bindScope(action, guardSignal)
          if (!bound || targets.length !== 1 || targets[0]!.ref !== bound.ref || !active()) return false
          pending = contract; next++
          return true
        })
        const combined = AbortSignal.any([host.signal, signal])
        runReport = await runPlan(variant, input.inputs, { ...host, signal: combined })
        return runReport.outcome === 'success' && next === matched.length ? 'completed' as const : 'stopped' as const
      },
      async verifyFinal(signal) {
        if (!runReport || !active()) return 'unknown' as const
        const observed = await host.observe(signal)
        return observed.kind === 'observed' ? host.verifyGoal(observed.observation, runReport.outputs, signal) : 'unknown' as const
      },
    })
    return { ...result, ...(runReport ? { report: runReport } : {}) }
  } finally { input.setActionGuard(undefined); input.setMemorySource(undefined) }
}
