import type { BoundTarget, LogicalCall, PlanHost, PlanObservation } from '../runtime.js'
import { createWebObserver, type WebObserverOptions } from './observer.js'

type Delivery = 'delivered' | 'not_sent' | 'unknown'
type TrustedWebHostOptions = WebObserverOptions & {
  now: () => number
  sleep: (ms: number, signal: AbortSignal) => Promise<void>
  /** These callbacks are owned by the authorized host, never by the page or recipe. */
  focus: (signal: AbortSignal) => Promise<'confirmed' | 'changed' | 'unknown'>
  authorize: (target: BoundTarget, signal: AbortSignal) => Promise<boolean>
  allowedTarget: (target: BoundTarget) => boolean
  /** Independent caller policy checks the actual element and its current parent. */
  allowedElement: (element: Element, target: BoundTarget) => boolean
  readObjectScope: (observation: PlanObservation, signal: AbortSignal) => Promise<string | undefined>
  verify: (observation: PlanObservation, outputs: Readonly<Record<string, unknown>>, signal: AbortSignal) => Promise<boolean | 'unknown'>
  /** Synchronous trusted dispatch after the final checks; ambiguous outcome is unknown. */
  dispatch: (element: Element) => Delivery
}

/** An opt-in host for an already authorized DOM scope. Does not discover or open a page. */
export function createWebPlanHost(options: TrustedWebHostOptions): PlanHost & { dispose(): void } {
  const observer = createWebObserver(options)
  let current: PlanObservation | undefined
  let establishedScope: string | undefined
  const approved = new Map<string, BoundTarget>()
  const permitted = (target: BoundTarget) => {
    try { return !!current && target.observationId === current.observationId && observer.isFresh(target.observationId) && options.allowedTarget(target) }
    catch { return false }
  }
  const alive = (signal: AbortSignal, deadline = Infinity) => {
    try { return !signal.aborted && !options.signal.aborted && options.now() < deadline && options.isCurrent() && options.isAuthorized() }
    catch { return false }
  }
  return {
    windowId: options.windowId, signal: options.signal, now: options.now, sleep: options.sleep,
    async observe(signal) {
      current = undefined; approved.clear()
      try {
        if (!alive(signal) || await options.focus(signal) !== 'confirmed' || !alive(signal)) return { kind: 'stopped', reason: 'focus_or_permission_unknown' }
        const result = observer.observe()
        if (result.kind !== 'observed' || !result.observation.snapshot.complete) return { kind: 'stopped', reason: 'web_observation_incomplete' }
        const candidate: PlanObservation = { ...result.observation, focus: 'confirmed' }
        const scope = await options.readObjectScope(candidate, signal)
        if (!alive(signal) || await options.focus(signal) !== 'confirmed' || !observer.isFresh(candidate.observationId)) return { kind: 'stopped', reason: 'web_observation_stale' }
        if (establishedScope !== undefined && scope !== establishedScope) return { kind: 'stopped', reason: 'web_scope_changed' }
        if (typeof scope === 'string' && scope.length > 0 && scope.length <= 256) establishedScope ??= scope
        current = { ...candidate, ...(typeof scope === 'string' && scope.length > 0 && scope.length <= 256 ? { scopeId: scope } : {}) }
        return { kind: 'observed', observation: current }
      } catch { return { kind: 'stopped', reason: 'web_observation_unavailable' } }
    },
    permitTarget(target) {
      if (!permitted(target)) return false
      approved.set(target.ref, { ...target })
      return true
    },
    async assessTarget(target, signal) {
      if (!alive(signal) || !permitted(target)) return 'unknown'
      const result = await observer.resolveAction(target.ref, target.observationId)
      try { return alive(signal) && permitted(target) && result.kind === 'resolved' && options.allowedElement(result.element, target) && await options.focus(signal) === 'confirmed' && alive(signal) && permitted(target) ? 'actionable' : 'unknown' }
      catch { return 'unknown' }
    },
    canBatch: () => false,
    async guardedCall(call: LogicalCall) {
      const args = call.args && typeof call.args === 'object' ? call.args as Record<string, unknown> : undefined
      const steps = args?.steps
      if (call.name !== 'computer_batch' || !current || !alive(call.signal, call.deadline) || args?.observation_id !== current.observationId || !Array.isArray(steps) || steps.length !== 1 || call.nodeIds.length !== 1) return { kind: 'stopped', reason: 'invalid_web_call', delivery: 'not_sent' }
      const step = steps[0] as { action?: unknown; target?: { kind?: unknown; ref?: unknown; observation_id?: unknown } }
      if (step?.action !== 'click' || step.target?.kind !== 'ref' || typeof step.target.ref !== 'string' || step.target.observation_id !== current.observationId) return { kind: 'stopped', reason: 'invalid_web_target', delivery: 'not_sent' }
      // Reconstruct the target from host-approved, already-bound refs, never recipe authority.
      const target = approved.get(step.target.ref)
      if (!target || !permitted(target) || !await options.authorize(target, call.signal) || !alive(call.signal, call.deadline)) return { kind: 'stopped', reason: 'web_target_denied', delivery: 'not_sent' }
      if (await options.focus(call.signal) !== 'confirmed' || !alive(call.signal, call.deadline)) return { kind: 'stopped', reason: 'focus_or_permission_unknown', delivery: 'not_sent' }
      const resolved = await observer.resolveAction(target.ref, target.observationId)
      if (resolved.kind !== 'resolved' || !permitted(target) || !alive(call.signal, call.deadline)) return { kind: 'stopped', reason: 'web_target_stale', delivery: 'not_sent' }
      if (await options.focus(call.signal) !== 'confirmed' || !permitted(target) || !alive(call.signal, call.deadline)) return { kind: 'stopped', reason: 'focus_or_permission_unknown', delivery: 'not_sent' }
      try { if (!options.allowedElement(resolved.element, target)) return { kind: 'stopped', reason: 'web_target_denied', delivery: 'not_sent' } }
      catch { return { kind: 'stopped', reason: 'web_target_denied', delivery: 'not_sent' } }
      if (!permitted(target) || !alive(call.signal, call.deadline)) return { kind: 'stopped', reason: 'web_target_stale', delivery: 'not_sent' }
      current = undefined; approved.clear()
      let delivery: Delivery
      try { delivery = options.dispatch(resolved.element) } catch { delivery = 'unknown' }
      if (!['delivered', 'not_sent', 'unknown'].includes(delivery)) delivery = 'unknown'
      const receipt = { index: 0, delivery, effect: 'not_verified' as const }
      call.reportDelivery?.({ ok: delivery === 'delivered', receipts: [receipt] })
      let postKnown = false
      try { postKnown = alive(call.signal, call.deadline) && await options.focus(call.signal) === 'confirmed' && alive(call.signal, call.deadline) }
      catch { postKnown = false }
      return { kind: 'allowed', result: { ok: delivery === 'delivered' && postKnown, receipts: [receipt], ...(!postKnown ? { post_verification: 'post_dispatch_state_unknown' } : {}) } }
    },
    async verifyGoal(observation, outputs, signal) {
      try {
        if (!alive(signal) || current?.observationId !== observation.observationId || !observer.isFresh(observation.observationId) || await options.focus(signal) !== 'confirmed') return 'unknown'
        const result = await options.verify(observation, outputs, signal)
        return alive(signal) && observer.isFresh(observation.observationId) ? result : 'unknown'
      } catch { return 'unknown' }
    },
    dispose() { current = undefined; establishedScope = undefined; approved.clear(); observer.dispose() },
  }
}
