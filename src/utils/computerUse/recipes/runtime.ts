import type { Recipe, RecipeNode, RecipePlan } from './schema.js'
import { randomUUID } from 'node:crypto'
import { validateRecipe } from './validate.js'
import { evaluate, fieldValue, locate, object, resolveValue, scalar, type Frame, type Predicate, type Scalar } from './snapshot.js'

export type PlanObservation = {
  observationId: string
  windowId: string
  focus: 'confirmed' | 'changed' | 'unknown'
  /** Host-proven business-object scope; never supplied by the plan. */
  scopeId?: string
  snapshot: unknown
}
export type ObserveResult = { kind: 'observed'; observation: PlanObservation } | { kind: 'stopped'; reason: string }
export type BoundTarget = { id: string; role: string; name?: string; ref: string; observationId: string; identity?: string }
export type LogicalCall = { name: 'computer_click' | 'computer_batch'; args: unknown; nodeIds: readonly string[]; signal: AbortSignal; deadline: number; reportDelivery?: (result: unknown) => void }
export type GuardedCallResult = { kind: 'allowed'; result: unknown } | { kind: 'stopped'; reason: string; delivery: 'not_sent' | 'unknown' }
export interface PlanHost {
  readonly windowId: string
  readonly signal: AbortSignal
  now(): number
  sleep(ms: number, signal: AbortSignal): Promise<void>
  observe(signal: AbortSignal): Promise<ObserveResult>
  permitTarget(target: BoundTarget): boolean
  assessTarget(target: BoundTarget, signal: AbortSignal): Promise<'actionable' | 'disabled' | 'unknown'>
  canBatch(targets: readonly BoundTarget[]): boolean
  guardedCall(call: LogicalCall): Promise<GuardedCallResult>
  verifyGoal(observation: PlanObservation, outputs: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<boolean | 'unknown'>
}
/** Only a trusted in-process host may consume a single-use, session-bound continuation permit. */
export interface ContinuationPlanHost extends PlanHost {
  readonly sharedDeadline: number
  consumeContinuation(token: string, recipe: Recipe, inputs: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<{ entry: string; startedAt: number; deadline: number } | undefined>
}
export type RunReceipt = { nodeId: string; actionIndex: number; delivery: 'not_sent' | 'delivered' | 'unknown'; effect: 'verified' | 'not_verified' | 'contradicted' }
export type TraceEvent = { stack: string[]; event: 'enter' | 'true' | 'false' | 'unknown' | 'ready' | 'timeout'; elapsedMs: number; remainingMs: number }
export type RunReport = { runId: string; planId: string; revision: number; outcome: 'success' | 'failure' | 'pause'; reason: string; nodeId?: string; deliveryErrorCode?: string; postVerification?: string; stack: string[]; receipts: RunReceipt[]; outputs: Record<string, unknown>; metrics: { observations: number; batches: number; actions: number; waits: number }; trace: TraceEvent[]; traceTruncated: boolean; deliveryBoundary: { unconfirmed: number; explicitlyNotSent: number; future: null } }

function inputsFor(plan: RecipePlan, values: Record<string, unknown>): Record<string, Scalar> | undefined {
  const output: Record<string, Scalar> = Object.create(null)
  if (!values || typeof values !== 'object' || Array.isArray(values)) return undefined
  const prototype = Object.getPrototypeOf(values)
  if (prototype !== Object.prototype && prototype !== null) return undefined
  const descriptors = Object.getOwnPropertyDescriptors(values)
  if (Object.getOwnPropertySymbols(values).length || Object.values(descriptors).some(item => !('value' in item) || !item.enumerable)) return undefined
  if (Object.keys(values).length !== Object.keys(plan.inputs).length) return undefined
  for (const [id, spec] of Object.entries(plan.inputs)) {
    if (!Object.hasOwn(values, id)) return undefined
    const value = descriptors[id]?.value
    if (!scalar(value)) return undefined
    if (spec.type === 'integer' && (typeof value !== 'number' || !Number.isSafeInteger(value))) return undefined
    if (spec.type === 'number' && typeof value !== 'number') return undefined
    if (spec.type === 'boolean' && typeof value !== 'boolean') return undefined
    if (spec.type === 'string' && typeof value !== 'string') return undefined
    if ((spec.type === 'string' || spec.type === 'integer') && spec.enum && !spec.enum.some(item => item === value)) return undefined
    output[id] = value
  }
  return output
}

/** Execute only through injected host guards; the recipe never grants authority. */
async function runPlanInternal(recipe: Recipe, inputs: Record<string, unknown>, host: PlanHost, continuation?: { entry: string; startedAt: number; deadline: number; notBefore: number }): Promise<RunReport> {
  const report: RunReport = { runId: randomUUID(), planId: '', revision: 0, outcome: 'pause', reason: 'not_started', stack: [], receipts: [], outputs: {}, metrics: { observations: 0, batches: 0, actions: 0, waits: 0 }, trace: [], traceTruncated: false, deliveryBoundary: { unconfirmed: 0, explicitlyNotSent: 0, future: null } }
  const parsed = validateRecipe(recipe)
  let rootInputs: Record<string, Scalar> | undefined
  try { rootInputs = parsed.ok ? inputsFor(parsed.recipe.root, inputs) : undefined } catch { rootInputs = undefined }
  if (!parsed.ok || !rootInputs || !host.windowId) return { ...report, reason: 'invalid_plan_or_inputs' }
  const checked = parsed.recipe
  report.planId = checked.id; report.revision = checked.revision
  let lastTime: number
  try { lastTime = host.now() } catch { return { ...report, reason: 'clock_invalid' } }
  if (!Number.isFinite(lastTime)) return { ...report, reason: 'clock_invalid' }
  const startedAt = continuation?.startedAt ?? lastTime
  const deadline = Math.min(startedAt + checked.limits.totalMs, continuation?.deadline ?? Infinity)
  if (!Number.isFinite(startedAt) || startedAt > lastTime || !Number.isFinite(deadline) || deadline <= lastTime || (continuation && (lastTime < continuation.notBefore || !Object.hasOwn(checked.root.nodes, continuation.entry)))) return { ...report, reason: 'continuation_invalid_or_expired' }
  let observation: PlanObservation | undefined
  const now = () => { const current = host.now(); if (!Number.isFinite(current) || current < lastTime) throw new Error('clock_invalid'); lastTime = current; return current }
  const stopReason = () => host.signal.aborted ? 'cancelled' : now() >= deadline ? 'budget' : undefined
  const trace = (event: TraceEvent['event']) => {
    if (report.trace.length >= 1024) { report.traceTruncated = true; return }
    const current = now()
    report.trace.push({ stack: [...report.stack], event, elapsedMs: Math.max(0, Math.floor(current - startedAt)), remainingMs: Math.max(0, Math.floor(deadline - current)) })
  }
  const bounded = async <T>(operation: (signal: AbortSignal) => Promise<T>, end = deadline): Promise<{ kind: 'ok'; value: T } | { kind: 'stopped'; reason: string }> => {
    if (host.signal.aborted) return { kind: 'stopped', reason: 'cancelled' }
    const remaining = end - now()
    if (remaining <= 0) return { kind: 'stopped', reason: 'budget' }
    return await new Promise(resolve => {
      let done = false
      const controller = new AbortController()
      const finish = (result: { kind: 'ok'; value: T } | { kind: 'stopped'; reason: string }) => {
        if (done) return
        done = true
        if (result.kind === 'stopped') controller.abort()
        clearTimeout(timer); host.signal.removeEventListener('abort', onAbort); resolve(result)
      }
      const onAbort = () => finish({ kind: 'stopped', reason: 'cancelled' })
      const timer = setTimeout(() => finish({ kind: 'stopped', reason: 'budget' }), remaining)
      host.signal.addEventListener('abort', onAbort, { once: true })
      if (host.signal.aborted) { onAbort(); return }
      Promise.resolve().then(() => {
        if (done || host.signal.aborted) throw new Error('cancelled')
        return operation(controller.signal)
      }).then(value => finish({ kind: 'ok', value }), () => finish({ kind: 'stopped', reason: 'host_error' }))
    })
  }
  const refresh = async (force = false, end = deadline): Promise<boolean> => {
    if (stopReason()) return false
    if (observation && !force) return true
    report.metrics.observations++
    const boundedResult = await bounded(signal => host.observe(signal), end)
    if (boundedResult.kind !== 'ok') { report.reason = boundedResult.reason; return false }
    const result = boundedResult.value
    if (result.kind !== 'observed') { report.reason = result.reason; return false }
    if (stopReason()) return false
    if (now() >= end) { report.reason = 'wait_timeout'; return false }
    if (result.observation.focus !== 'confirmed') { report.reason = 'focus_unconfirmed'; return false }
    const snap = object(result.observation.snapshot)
    if (result.observation.windowId !== host.windowId || object(snap?.window)?.id !== host.windowId) { report.reason = 'window_changed'; return false }
    observation = result.observation
    return true
  }
  const predicatesFor = (frame: Frame, actionId: string): Predicate[] => Object.values(frame.plan.nodes).flatMap(node => {
    const list = node.kind === 'branch' ? [node.condition] : node.kind === 'wait' ? node.all : node.kind === 'click' ? [node.effect] : node.kind === 'independentGroup' ? [...node.actions.map(a => a.effect), ...node.verify] : node.kind === 'finish' ? node.verify : []
    return list.filter(p => 'changedSince' in p && p.changedSince === actionId)
  })
  const capture = (frame: Frame, actionId: string): boolean => {
    for (const predicate of predicatesFor(frame, actionId)) {
      const found = locate(observation!, frame, predicate.target)
      const value = fieldValue(found, predicate.field)
      const scopeId = observation!.scopeId
      if (found.state !== 'found' || !found.identity || !scopeId || value === undefined) return false
      frame.baselines.set(`${actionId}:${predicate.target}:${predicate.field}`, { identity: found.identity, scopeId, value })
    }
    return true
  }
  const bind = async (frame: Frame, targetId: string): Promise<BoundTarget | undefined> => {
    if (!observation || observation.focus !== 'confirmed') { report.reason = 'focus_unconfirmed'; return undefined }
    const found = locate(observation, frame, targetId)
    if (found.state !== 'found') { report.reason = found.state === 'missing' ? 'target_missing' : 'target_unknown'; return undefined }
    const ref = found.node.ref_id
    const snap = object(observation.snapshot)
    const prefix = `@${snap?.snapshot_id}:`
    if (typeof ref !== 'string' || !ref.startsWith(prefix) || !/^e[0-9]+$/.test(ref.slice(prefix.length))) { report.reason = 'ref_unavailable'; return undefined }
    const target: BoundTarget = { id: targetId, role: String(found.node.role), ...(typeof found.node.name === 'string' ? { name: found.node.name } : {}), ...(found.identity ? { identity: found.identity } : {}), ref, observationId: observation.observationId }
    if (!host.permitTarget(target)) { report.reason = 'target_not_permitted'; return undefined }
    const assessed = await bounded(signal => host.assessTarget(target, signal))
    if (assessed.kind !== 'ok') { report.reason = assessed.reason; return undefined }
    const status = assessed.value
    if (status !== 'actionable') { report.reason = status === 'disabled' ? 'target_disabled' : 'target_actionability_unknown'; return undefined }
    if (stopReason()) { report.reason = stopReason()!; return undefined }
    return target
  }
  const dispatch = async (nodeIds: string[], targets: BoundTarget[], indexes = targets.map((_, index) => index)): Promise<boolean> => {
    if (stopReason()) { report.reason = stopReason()!; return false }
    const observationId = targets[0]!.observationId
    const steps = targets.map(target => ({ action: 'click', target: { kind: 'ref', observation_id: target.observationId, ref: target.ref } }))
    report.metrics.batches++; report.metrics.actions += nodeIds.length
    let progress: unknown
    let acceptingProgress = true
    const guarded = await bounded(signal => host.guardedCall({ name: 'computer_batch', args: { observation_id: observationId, steps }, nodeIds, signal, deadline, reportDelivery: value => { if (acceptingProgress) progress = value } }))
    acceptingProgress = false
    observation = undefined
    const appendReceipts = (result: unknown) => {
      const body = object(result), receipts = Array.isArray(body?.receipts) ? body.receipts : []
      const code = object(body?.error)?.code
      if (typeof code === 'string') report.deliveryErrorCode = new Set(['NATIVE_TIMEOUT', 'NATIVE_CONTRACT', 'TIMEOUT', 'CANCELLED', 'POLICY_DENIED', 'ACTION_FAILED', 'observation_stale', 'batch_effect_unverified']).has(code) ? code : 'other'
      if (body?.post_verification === 'post_dispatch_state_unknown' || body?.post_verification === 'batch_effect_unavailable') report.postVerification = body.post_verification
      const nativeProgress = object(body?.native_progress)
      const notStarted = nativeProgress?.not_started_commands === nodeIds.length - receipts.length
      for (const [index, nodeId] of nodeIds.entries()) {
        const entry = object(receipts[index]); const delivery = entry?.index === index ? entry.delivery : undefined
        const actual = delivery === 'delivered' || delivery === 'not_sent' ? delivery : !entry && notStarted ? 'not_sent' : 'unknown'
        report.receipts.push({ nodeId, actionIndex: indexes[index]!, delivery: actual, effect: entry?.effect === 'contradicted' ? 'contradicted' : 'not_verified' })
      }
      return { body, receipts }
    }
    if (guarded.kind !== 'ok') {
      appendReceipts(progress)
      report.reason = guarded.reason
      return false
    }
    const result = guarded.value
    if (result.kind === 'stopped') {
      if (progress !== undefined) appendReceipts(progress)
      else report.receipts.push(...nodeIds.map((nodeId, index) => ({ nodeId, actionIndex: indexes[index]!, delivery: result.delivery, effect: 'not_verified' as const })))
      report.reason = result.reason
      return false
    }
    const { body, receipts } = appendReceipts(result.result)
    if (stopReason()) { report.reason = stopReason()!; return false }
    if (body?.ok !== true || receipts.length !== nodeIds.length || report.receipts.slice(-nodeIds.length).some(r => r.delivery !== 'delivered' || r.effect === 'contradicted')) { report.reason = 'delivery_unconfirmed'; return false }
    return true
  }
  const run = async (name: string, plan: RecipePlan, values: Record<string, Scalar>, depth: number): Promise<Record<string, unknown> | undefined> => {
    if (depth > 32) { report.reason = 'depth'; return undefined }
    const frame: Frame = { plan, inputs: values, outputs: Object.create(null), baselines: new Map() }
    let pendingEffects: Predicate[] = []
    let pendingReceipts = 0
    const unresolved = new Set<string>()
    let nodeId = depth === 0 && continuation ? continuation.entry : plan.entry
    while (true) {
      report.nodeId = nodeId; report.stack = [...report.stack.slice(0, depth), `${name}:${nodeId}`]
      if (stopReason()) { report.reason = stopReason()!; return undefined }
      trace('enter')
      const node = plan.nodes[nodeId]!
      if (node.kind === 'observe') { if (!await refresh()) return undefined; nodeId = node.next; continue }
      if (node.kind === 'branch') {
        if (!await refresh()) return undefined
        const result = evaluate(node.condition, frame, observation!)
        const key = JSON.stringify(node.condition)
        if (result === 'unknown') unresolved.add(key)
        else unresolved.delete(key)
        trace(result === 'unknown' ? 'unknown' : result ? 'true' : 'false')
        nodeId = result === true ? node.whenTrue : result === false ? node.whenFalse : node.whenUnknown
        continue
      }
      if (node.kind === 'wait') {
        report.metrics.waits++
        const waitStarted = now()
        const end = Math.min(deadline, waitStarted + node.timeoutMs)
        const earliest = node.earliest ? (node.earliest.from === 'plan_start' ? startedAt : waitStarted) + node.earliest.delayMs : waitStarted
        let state: boolean | 'unknown' = 'unknown'
        let polls = 0
        while (now() < earliest && now() < end && !stopReason() && polls++ < 1024) {
          const delay = await bounded(signal => host.sleep(Math.min(earliest, end) - now(), signal), end)
          if (delay.kind !== 'ok') {
            if (delay.reason !== 'budget' || stopReason()) { report.reason = delay.reason; return undefined }
            break
          }
        }
        if (stopReason()) { report.reason = stopReason()!; return undefined }
        if (now() < earliest) {
          for (const predicate of node.all) unresolved.add(JSON.stringify(predicate))
          const expired = now() >= end
          trace(expired ? 'timeout' : 'unknown')
          nodeId = expired ? node.onTimeout : node.onUnknown
          continue
        }
        // A time gate never licenses a click: the decision uses a fresh observation.
        if (node.earliest) observation = undefined
        while (now() < end && !stopReason() && polls++ < 1024) {
          if (!await refresh(false, end)) {
            if ((report.reason === 'wait_timeout' || report.reason === 'budget') && !stopReason()) { state = 'unknown'; break }
            return undefined
          }
          if (now() >= end) { state = 'unknown'; break }
          const values = node.all.map(p => evaluate(p, frame, observation!))
          state = values.every(v => v === true) ? true : values.some(v => v === 'unknown') ? 'unknown' : false
          if (state === true) break
          const sleep = await bounded(signal => host.sleep(Math.min(100, Math.max(1, end - now())), signal), end)
          if (sleep.kind !== 'ok') {
            if (sleep.reason !== 'budget' || stopReason()) { report.reason = sleep.reason; return undefined }
            break
          }
          observation = undefined
        }
        if (stopReason()) { report.reason = stopReason()!; return undefined }
        if (state === true && pendingEffects.some(p => evaluate(p, frame, observation!) !== true)) { report.reason = 'effect_unverified'; return undefined }
        if (state === true) {
          for (const predicate of node.all) unresolved.delete(JSON.stringify(predicate))
          if (pendingReceipts) for (const receipt of report.receipts.slice(-pendingReceipts)) if (receipt.delivery === 'delivered') receipt.effect = 'verified'
          pendingEffects = []
          pendingReceipts = 0
        } else {
          for (const predicate of node.all) unresolved.add(JSON.stringify(predicate))
        }
        trace(state === true ? 'ready' : state === 'unknown' ? 'unknown' : 'timeout')
        nodeId = state === true ? node.onReady : state === 'unknown' ? node.onUnknown : node.onTimeout
        continue
      }
      if (node.kind === 'read') {
        if (!await refresh()) return undefined
        const value = fieldValue(locate(observation!, frame, node.target), node.field)
        if (value === undefined || typeof value !== plan.outputs[node.output]) { report.reason = 'read_unknown_or_type'; return undefined }
        frame.outputs[node.output] = value; nodeId = node.next; continue
      }
      if (node.kind === 'call') {
        if (unresolved.size || pendingEffects.length) { report.reason = 'prior_condition_unknown'; return undefined }
        const child = checked.subplans[node.plan]!
        const raw = Object.fromEntries(Object.entries(node.args).map(([key, value]) => [key, resolveValue(value, frame)]))
        const args = inputsFor(child, raw)
        if (!args) { report.reason = 'invalid_child_inputs'; return undefined }
        const childOutputs = await run(node.plan, child, args, depth + 1)
        if (!childOutputs) return undefined
        for (const [childOutput, parentOutput] of Object.entries(node.outputs)) frame.outputs[parentOutput] = childOutputs[childOutput]
        nodeId = node.next; continue
      }
      if (node.kind === 'finish') {
        if (node.outcome !== 'success') { report.reason = node.reason ?? node.outcome; report.outcome = node.outcome; return undefined }
        if (!await refresh()) return undefined
        if (node.verify.some(p => evaluate(p, frame, observation!) !== true) || Object.keys(plan.outputs).some(key => !Object.hasOwn(frame.outputs, key))) { report.reason = 'terminal_unverified'; return undefined }
        if (pendingEffects.length || unresolved.size) { report.reason = 'terminal_unverified'; return undefined }
        if (depth === 0) {
          const verified = await bounded(signal => host.verifyGoal(observation!, Object.freeze({ ...frame.outputs }), signal))
          if (verified.kind !== 'ok') { report.reason = verified.reason; return undefined }
          if (verified.value !== true) { report.reason = 'caller_goal_unverified'; return undefined }
        }
        if (stopReason()) { report.reason = stopReason()!; return undefined }
        return { ...frame.outputs }
      }
      if (unresolved.size || pendingEffects.length) { report.reason = 'prior_condition_unknown'; return undefined }
      if (!await refresh() || !capture(frame, nodeId)) { if (report.reason === 'not_started') report.reason = 'baseline_unknown'; return undefined }
      const actions = node.kind === 'click' ? [{ target: node.target, effect: node.effect }] : node.actions
      const bound: BoundTarget[] = []
      for (const action of actions) { const target = await bind(frame, action.target); if (!target) return undefined; bound.push(target) }
      if (new Set(bound.map(target => target.ref)).size !== bound.length) { report.reason = 'duplicate_target_ref'; return undefined }
      const identities = bound.map(target => target.identity).filter((value): value is string => value !== undefined)
      if (new Set(identities).size !== identities.length) { report.reason = 'duplicate_target_identity'; return undefined }
      if (bound.length > 1 && !host.canBatch(bound)) {
        if (identities.length !== bound.length) { report.reason = 'target_identity_unverified'; return undefined }
        for (const [index, action] of actions.entries()) {
          if (index && !await refresh()) return undefined
          const target = index ? await bind(frame, action.target) : bound[index]
          if (!target || !target.identity || target.identity !== bound[index]!.identity || bound.slice(0, index).some(previous => previous.identity === target.identity)) { report.reason = 'target_identity_changed'; return undefined }
          if (!await dispatch([nodeId], [target], [index]) || !await refresh()) return undefined
          if (evaluate(action.effect, frame, observation!) !== true) { report.reason = 'effect_unverified'; return undefined }
          report.receipts[report.receipts.length - 1]!.effect = 'verified'
        }
      } else if (!await dispatch(actions.map(() => nodeId), bound) || !await refresh()) return undefined
      const verified = actions.every(action => evaluate(action.effect, frame, observation!) === true)
      const groupVerified = node.kind !== 'independentGroup' || node.verify.every(p => evaluate(p, frame, observation!) === true)
      if (!verified || !groupVerified) {
        const next = plan.nodes[node.next]
        const effects = [...actions.map(action => action.effect), ...(node.kind === 'independentGroup' ? node.verify : [])]
        if (next?.kind !== 'wait' || effects.some(effect => !next.all.some(condition => JSON.stringify(condition) === JSON.stringify(effect)))) { report.reason = 'effect_unverified'; return undefined }
        pendingEffects = effects
        pendingReceipts = actions.length
      } else for (const receipt of report.receipts.slice(-actions.length)) receipt.effect = 'verified'
      nodeId = node.next
    }
  }
  try {
    const completed = await run('root', checked.root, rootInputs, 0)
    if (completed) { report.outcome = 'success'; report.reason = 'verified'; report.outputs = completed }
    else if (report.reason === 'not_started') report.reason = stopReason() ?? 'observation_unavailable'
  } catch (error) { report.reason = error instanceof Error && error.message === 'clock_invalid' ? 'clock_invalid' : host.signal.aborted ? 'cancelled' : 'host_error' }
  report.deliveryBoundary = { unconfirmed: report.receipts.filter(item => item.delivery === 'unknown').length, explicitlyNotSent: report.receipts.filter(item => item.delivery === 'not_sent').length, future: null }
  return report
}

/** Standard execution always starts at the plan entry. */
export async function runPlan(recipe: Recipe, inputs: Record<string, unknown>, host: PlanHost): Promise<RunReport> {
  return runPlanInternal(recipe, inputs, host)
}

/** Prove the suffix needs no prior outputs or changed-since baselines; keep no prefix state. */
function independentSuffix(recipe: Recipe, entry: string): boolean {
  if (!Object.hasOwn(recipe.root.nodes, entry)) return false
  const reachable = new Set<string>(), pending = [entry]
  while (pending.length) {
    const id = pending.pop()!
    if (reachable.has(id)) continue
    const node = recipe.root.nodes[id]
    if (!node) return false
    reachable.add(id)
    if (node.kind === 'branch') pending.push(node.whenTrue, node.whenFalse, node.whenUnknown)
    else if (node.kind === 'wait') pending.push(node.onReady, node.onTimeout, node.onUnknown)
    else if (node.kind !== 'finish') pending.push(node.next)
  }
  const suffix = structuredClone(recipe)
  suffix.root.entry = entry
  suffix.root.nodes = Object.fromEntries(Object.entries(suffix.root.nodes).filter(([id]) => reachable.has(id)))
  return validateRecipe(suffix).ok
}

/** Internal host-only entry: the host authenticates, rechecks and consumes the opaque permit. */
export async function resumePlanFromPermit(recipe: Recipe, inputs: Record<string, unknown>, host: ContinuationPlanHost, token: string): Promise<RunReport> {
  const failure = (reason: string): RunReport => ({ runId: randomUUID(), planId: '', revision: 0, outcome: 'pause', reason, stack: [], receipts: [], outputs: {}, metrics: { observations: 0, batches: 0, actions: 0, waits: 0 }, trace: [], traceTruncated: false, deliveryBoundary: { unconfirmed: 0, explicitlyNotSent: 0, future: null } })
  const checked = validateRecipe(recipe)
  let safeInputs: Record<string, Scalar> | undefined
  try { safeInputs = checked.ok ? inputsFor(checked.recipe.root, inputs) : undefined } catch { safeInputs = undefined }
  if (!checked.ok || !safeInputs) return failure('invalid_plan_or_inputs')
  let now: number
  try { now = host.now() } catch { return failure('clock_invalid') }
  const remaining = host.sharedDeadline - now
  if (!token || token.length > 256 || !Number.isFinite(remaining) || remaining <= 0 || host.signal.aborted) return failure('continuation_invalid_or_expired')
  const controller = new AbortController()
  const permit = await new Promise<Awaited<ReturnType<ContinuationPlanHost['consumeContinuation']>>>(resolve => {
    let done = false
    const finish = (value: Awaited<ReturnType<ContinuationPlanHost['consumeContinuation']>>) => { if (done) return; done = true; if (!value) controller.abort(); clearTimeout(timer); host.signal.removeEventListener('abort', abort); resolve(value) }
    const abort = () => finish(undefined)
    const timer = setTimeout(abort, remaining)
    host.signal.addEventListener('abort', abort, { once: true })
    if (host.signal.aborted) { abort(); return }
    Promise.resolve().then(() => { if (done || host.signal.aborted) throw new Error('cancelled'); return host.consumeContinuation(token, checked.recipe, safeInputs, controller.signal) }).then(finish, abort)
  })
  let after: number
  try { after = host.now() } catch { return failure('clock_invalid') }
  if (!permit || host.signal.aborted || !Number.isFinite(after) || after < now || after >= host.sharedDeadline || !Number.isFinite(permit.deadline) || permit.deadline > host.sharedDeadline) return failure('continuation_invalid_or_expired')
  if (!Object.hasOwn(checked.recipe.root.nodes, permit.entry)) return failure('continuation_invalid_or_expired')
  if (!independentSuffix(checked.recipe, permit.entry)) return failure('continuation_requires_prefix_state')
  return runPlanInternal(checked.recipe, safeInputs, host, { ...permit, notBefore: after })
}
