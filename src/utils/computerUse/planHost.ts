import type { PlanHost, PlanObservation, BoundTarget, LogicalCall, GuardedCallResult } from './recipes/runtime.js'
import type { RunPlanInput } from './planTool.js'
import { createHash } from 'node:crypto'
import { locate, type Frame } from './recipes/snapshot.js'
import { isProtectedNode } from './recipes/protection.js'

type Obj = Record<string, unknown>
type Scope = RunPlanInput['allowed_targets'][number]
type ToolName = 'computer_observe' | 'computer_click' | 'computer_batch' | 'desktop'
type HostIO = {
  windowId: string
  signal: AbortSignal
  isCurrent: () => boolean
  authorize: (name: ToolName, args: Record<string, unknown>, signal: AbortSignal) => Promise<boolean | 'stale'>
  execute: (name: ToolName, args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>
  validateSource?: (signal: AbortSignal) => Promise<boolean>
  reserveActions?: (count: number, signal: AbortSignal) => boolean
  validateAction?: (observation: PlanObservation, targets: readonly BoundTarget[], signal: AbortSignal, nodeIds: readonly string[]) => Promise<boolean>
  now: () => number
  sleep: (ms: number, signal: AbortSignal) => Promise<void>
}
const object = (value: unknown): Obj | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Obj : undefined
const scalar = (value: unknown): value is string | number | boolean => typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))

const matches = (node: Obj, selector: Scope['target']) => node.role === selector.role && (selector.name === undefined || node.name === selector.name) && (selector.automation_id === undefined || (object(node.native_id)?.kind === 'automation_id' && object(node.native_id)?.value === selector.automation_id))
const stableIdentity = (node: Obj): string | undefined => {
  const native = object(node.native_id)
  return typeof native?.kind === 'string' && typeof native.value === 'string' && native.kind.length > 0 && native.value.length > 0 ? JSON.stringify([node.role, native.kind, native.value]) : undefined
}

type IndexedNode = { node: Obj; parents: Obj[]; protected: boolean }
type SnapshotIndex = { valid: boolean; roles: Map<string, IndexedNode[]>; names: Map<string, IndexedNode[]>; ids: Map<string, IndexedNode[]>; protectedRoles: WeakMap<object, Set<string>> }
const snapshotIndexes = new WeakMap<object, SnapshotIndex>()
const indexKey = (...parts: string[]) => JSON.stringify(parts)
function snapshotIndex(snapshot: unknown): SnapshotIndex | undefined {
  const source = object(snapshot), tree = object(source?.tree)
  if (!source || !tree) return undefined
  const cached = snapshotIndexes.get(source); if (cached) return cached
  const index: SnapshotIndex = { valid: true, roles: new Map(), names: new Map(), ids: new Map(), protectedRoles: new WeakMap() }
  const add = (map: Map<string, IndexedNode[]>, key: string, entry: IndexedNode) => { const values = map.get(key) ?? []; values.push(entry); map.set(key, values) }
  const stack: Array<{ node: Obj; parents: Obj[]; protected: boolean; depth: number }> = [{ node: tree, parents: [], protected: false, depth: 0 }]
  const refs = new Set<string>(), siblingIds = new WeakMap<object, Set<string>>(); let count = 0
  if (source.complete !== true || typeof source.snapshot_id !== 'string' || typeof source.ref_count !== 'number' || !Number.isSafeInteger(source.ref_count) || source.ref_count < 0) index.valid = false
  while (stack.length && index.valid) {
    const item = stack.pop()!, node = item.node, children = node.children
    if (++count > 20000 || item.depth > 128 || node.subtree_truncated === true || (children !== undefined && !Array.isArray(children)) || (typeof node.children_count === 'number' && node.children_count > (Array.isArray(children) ? children.length : 0))) { index.valid = false; break }
    const protectedValue = item.protected || isProtectedNode(node), ref = node.ref_id, native = object(node.native_id), parent = item.parents.at(-1)
    if (ref !== undefined) {
      const prefix = `@${source.snapshot_id}:`
      if (typeof ref !== 'string' || !ref.startsWith(prefix) || !/^e[0-9]+$/.test(ref.slice(prefix.length)) || refs.has(ref)) { index.valid = false; break }
      refs.add(ref)
    }
    if (parent && typeof native?.kind === 'string' && typeof native.value === 'string') {
      const seen = siblingIds.get(parent) ?? new Set<string>(), identity = indexKey(native.kind, native.value)
      if (seen.has(identity)) { index.valid = false; break }
      seen.add(identity); siblingIds.set(parent, seen)
    }
    const entry: IndexedNode = { node, parents: item.parents, protected: protectedValue }
    if (typeof node.role === 'string') {
      add(index.roles, node.role, entry)
      if (protectedValue) for (const ancestor of item.parents) { const roles = index.protectedRoles.get(ancestor) ?? new Set<string>(); roles.add(node.role); index.protectedRoles.set(ancestor, roles) }
      if (typeof node.name === 'string') add(index.names, indexKey(node.role, node.name), entry)
      if (native?.kind === 'automation_id' && typeof native.value === 'string') add(index.ids, indexKey(node.role, native.value), entry)
    }
    if (Array.isArray(children)) for (const child of children) {
      const value = object(child); if (!value) { index.valid = false; break }
      stack.push({ node: value, parents: [...item.parents, node], protected: protectedValue, depth: item.depth + 1 })
    }
  }
  if (refs.size !== source.ref_count) index.valid = false
  // Native JSON snapshots must not be mutated after the index is built.
  const objects: object[] = [source]; const seen = new Set<object>()
  while (objects.length && index.valid) {
    const item = objects.pop()!; if (seen.has(item) || seen.size >= 100000) { index.valid = false; break }
    seen.add(item)
    for (const value of Object.values(item)) if (value && typeof value === 'object') objects.push(value)
    Object.freeze(item)
  }
  snapshotIndexes.set(source, index)
  return index
}

/** One validated immutable index per snapshot; ambiguity and protected matches fail closed. */
export function findScoped(snapshot: unknown, scope: Scope): Obj | undefined {
  const index = snapshotIndex(snapshot); if (!index?.valid) return undefined
  const candidates = (selector: Scope['target']) => selector.automation_id !== undefined ? index.ids.get(indexKey(selector.role, selector.automation_id)) ?? [] : selector.name !== undefined ? index.names.get(indexKey(selector.role, selector.name)) ?? [] : index.roles.get(selector.role) ?? []
  const parents = candidates(scope.within).filter(item => matches(item.node, scope.within))
  if (parents.length !== 1 || parents[0]!.protected) return undefined
  const source = object(snapshot)
  if (source?.ref_count === 0 && (!scope.target.automation_id || (parents[0]!.parents.length > 0 && !scope.within.automation_id))) return undefined
  const parent = parents[0]!.node
  if (index.protectedRoles.get(parent)?.has(scope.target.role)) return undefined
  const found = candidates(scope.target).filter(item => item.parents.includes(parent) && matches(item.node, scope.target))
  return found.length === 1 && !found[0]!.protected ? found[0]!.node : undefined
}

function safeField(node: Obj, field: string): string | number | boolean | undefined {
  const role = typeof node.role === 'string' ? node.role.toLowerCase() : ''
  const states = Array.isArray(node.states) ? node.states : []
  if (isProtectedNode(node) || role.includes('password') || states.some(state => typeof state === 'string' && /password|protected|secure|sensitive/i.test(state))) return undefined
  if (field === 'exists') return true
  if (field === 'name' || field === 'value') return scalar(node[field]) && (typeof node[field] !== 'string' || node[field].length <= 4096) ? node[field] as string | number | boolean : undefined
  const positive: Record<string, string> = { selected: 'selected', expanded: 'expanded', enabled: 'enabled' }
  const negative: Record<string, string> = { selected: 'unselected', expanded: 'collapsed', enabled: 'disabled' }
  const yes = states.includes(positive[field]), no = states.includes(negative[field])
  if (yes && no) return undefined
  if (typeof node[field] === 'boolean') {
    if ((node[field] === true && no) || (node[field] === false && yes)) return undefined
    return node[field] as boolean
  }
  if (yes) return true
  if (no) return false
  return undefined
}
function conflictingState(node: Obj, field: string): boolean {
  const states = Array.isArray(node.states) ? node.states : []
  const positive: Record<string, string> = { selected: 'selected', expanded: 'expanded', enabled: 'enabled' }
  const negative: Record<string, string> = { selected: 'unselected', expanded: 'collapsed', enabled: 'disabled' }
  const yes = states.includes(positive[field]), no = states.includes(negative[field]), value = node[field]
  return (yes && no) || (typeof value === 'boolean' && ((value && no) || (!value && yes)))
}

/** All IO callbacks are private to the existing wrapper queue and must enforce permissions. */
export function createPlanHost(input: RunPlanInput, io: HostIO): PlanHost & { metrics: { focusSamples: number; controlObservations: number; enabledReads: number; nativeBatches: number; nativeBatchSteps: number }; bindScope(scope: Scope, signal: AbortSignal): Promise<BoundTarget | undefined>; readScope(observation: PlanObservation, scope: Scope, field: RunPlanInput['goals'][number]['field']): string | number | boolean | undefined } {
  let foreground: string | undefined
  let current: PlanObservation | undefined
  let adjacent: PlanObservation | undefined
  let establishedScope: string | undefined
  const freshness = new Map<number, { scopeId: string; identity: string; before: string | number | boolean; delivered: boolean }>()
  const reboundCalls = new WeakSet<object>()
  const metrics = { focusSamples: 0, controlObservations: 0, enabledReads: 0, nativeBatches: 0, nativeBatchSteps: 0 }
  const usable = (signal = io.signal, deadline = Infinity) => io.windowId === input.window_id && !io.signal.aborted && !signal.aborted && io.now() < deadline && io.isCurrent()
  const invoke = async (name: ToolName, args: Record<string, unknown>, signal: AbortSignal) => {
    if (!usable(signal) || await io.authorize(name, args, signal) !== true || !usable(signal)) return undefined
    if (name === 'computer_observe' && args.kind === 'windows') metrics.focusSamples++
    if (name === 'computer_observe' && args.kind === 'controls') metrics.controlObservations++
    if (name === 'desktop') metrics.enabledReads++
    const result = await io.execute(name, args, signal)
    return usable(signal) ? object(result) : undefined
  }
  const focus = async (signal: AbortSignal): Promise<'confirmed' | 'changed' | 'unknown'> => {
    const response = await invoke('computer_observe', { kind: 'windows' }, signal)
    if (response?.ok !== true || !Array.isArray(response.windows)) return 'unknown'
    const ids = response.windows.filter(item => object(item)?.is_focused === true).map(item => object(item)?.id)
    if (ids.length !== 1 || typeof ids[0] !== 'string' || !/^w-[1-9][0-9]*$/.test(ids[0])) return 'unknown'
    if (foreground === undefined) foreground = ids[0]
    return foreground === ids[0] ? 'confirmed' : 'changed'
  }
  const permitted = (target: BoundTarget) => {
    if (!current || target.observationId !== current.observationId) return false
    return input.allowed_targets.some(scope => {
      const node = findScoped(current!.snapshot, scope)
      return node?.ref_id === target.ref && node.role === target.role && (target.name === undefined || node.name === target.name)
    })
  }
  const batchFor = (targets: readonly BoundTarget[]) => {
    if (!current || targets.length < 2 || new Set(targets.map(item => item.ref)).size !== targets.length || targets.some(item => !permitted(item))) return undefined
    return input.batch_groups.find(group => {
      if (group.targets.length !== targets.length || group.targets.some(scope => JSON.stringify(scope.within) !== JSON.stringify(group.targets[0]!.within))) return false
      if (group.effects.some(effect => { const before = safeField(findScoped(current!.snapshot, effect) ?? {}, effect.field); return effect.field === 'exists' || effect.field === 'name' || before === undefined || before === effect.equals })) return false
      const nodes = group.targets.map(scope => findScoped(current!.snapshot, scope))
      const refs = nodes.map(node => node?.ref_id)
      if (refs.some(ref => typeof ref !== 'string') || new Set(refs).size !== refs.length || refs.some((ref, index) => ref !== targets[index]?.ref)) return false
      return nodes.every(node => {
        const actions = node?.available_actions
        return node?.role === 'button' && Array.isArray(actions) && actions.includes('Click') && !actions.some(action => ['Toggle', 'Expand', 'Collapse', 'Scroll', 'ScrollTo', 'Select'].includes(String(action)))
      })
    })
  }
  const observe = async (signal: AbortSignal, reuseBefore = false, authorized = false) => {
    if (!reuseBefore && adjacent && usable(signal)) { const cached = adjacent; adjacent = undefined; return { kind: 'observed' as const, observation: cached } }
    adjacent = undefined
    const before = reuseBefore && usable(signal) ? 'confirmed' : await focus(signal)
    if (before !== 'confirmed') return { kind: 'stopped' as const, reason: `focus_${before}` }
    const args = { kind: 'controls', window_id: input.window_id }
    const response = authorized && usable(signal) ? (metrics.controlObservations++, object(await io.execute('computer_observe', args, signal))) : await invoke('computer_observe', args, signal)
    const observation = object(response?.observation), snapshot = object(response?.snapshot), window = object(snapshot?.window)
    const after = await focus(signal)
    if (after !== 'confirmed' || response?.ok !== true || typeof observation?.observation_id !== 'string' || window?.id !== input.window_id || !snapshot) return { kind: 'stopped' as const, reason: after !== 'confirmed' ? `focus_${after}` : 'observation_unavailable' }
    if (!snapshotIndex(snapshot)?.valid) return { kind: 'stopped' as const, reason: 'observation_unavailable' }
    const scope = input.object_scope
    const scopeNode = scope && findScoped(snapshot, scope)
    const scopeValue = scopeNode && safeField(scopeNode, scope!.field)
    let scopeMatches: boolean | undefined
    if (scope && scopeValue !== undefined) {
      if (scope.contains === undefined) scopeMatches = scopeValue === scope.equals
      else if (typeof scopeValue === 'string') {
        const values = scopeValue.split(/[;；]/).flatMap(part => { const position = part.search(/[：:]/); return position >= 0 && part.slice(0, position).trim() === scope.key ? [part.slice(position + 1).trim()] : [] })
        if (values.length === 1 && values[0]) scopeMatches = values[0] === scope.contains
      }
    }
    if (scopeNode && scopeValue !== undefined && scopeMatches === undefined) { current = undefined; return { kind: 'stopped' as const, reason: 'object_scope_unknown' } }
    if (scopeNode && scopeValue !== undefined && !scopeMatches) { current = undefined; return { kind: 'stopped' as const, reason: 'object_scope_mismatch' } }
    const scopeId = scope && scopeNode && scopeMatches
      ? createHash('sha256').update(JSON.stringify([input.window_id, scope.within, scope.target, scope.field, scope.key, scope.contains ?? scope.equals])).digest('hex')
      : undefined
    if (establishedScope && scopeId !== establishedScope) { current = undefined; return { kind: 'stopped' as const, reason: 'object_scope_changed' } }
    if (scopeId) establishedScope = scopeId
    current = Object.freeze({ observationId: observation.observation_id, windowId: input.window_id, focus: 'confirmed' as const, snapshot, ...(scopeId ? { scopeId } : {}) })
    return { kind: 'observed' as const, observation: current }
  }
  return {
    windowId: input.window_id, signal: io.signal, now: io.now, sleep: io.sleep, metrics,
    observe,
    permitTarget: permitted,
    async bindScope(scope, signal) {
      if (!current || !usable(signal)) return undefined
      const node = findScoped(current.snapshot, scope)
      if (!node || typeof node.ref_id !== 'string' || typeof node.role !== 'string') return undefined
      const bound: BoundTarget = { id: '', role: node.role, ...(typeof node.name === 'string' ? { name: node.name } : {}), ref: node.ref_id, observationId: current.observationId }
      return permitted(bound) && await this.assessTarget(bound, signal) === 'actionable' ? bound : undefined
    },
    readScope(observation, scope, field) {
      if (!current || observation !== current || observation.snapshot !== current.snapshot || observation.scopeId !== current.scopeId || observation.windowId !== io.windowId || observation.focus !== 'confirmed') return undefined
      const node = findScoped(observation.snapshot, scope)
      if (!node && field === 'exists') {
        const selector = (item: Scope['target']) => ({ role: item.role, ...(item.name ? { name: item.name } : {}), ...(item.automation_id ? { automationId: item.automation_id } : {}) })
        const frame: Frame = { plan: { inputs: {}, outputs: {}, targets: { scoped: { within: selector(scope.within), ...selector(scope.target) } }, entry: 'done', nodes: {} }, inputs: {}, outputs: {}, baselines: new Map() }
        return locate(observation, frame, 'scoped').state === 'missing' ? false : undefined
      }
      return node && safeField(node, field)
    },
    async assessTarget(target, signal) {
      if (!usable(signal) || !permitted(target) || !current) return 'unknown'
      const node = input.allowed_targets.map(scope => findScoped(current!.snapshot, scope)).find(item => item?.ref_id === target.ref)
      if (!node || !Array.isArray(node.available_actions) || !node.available_actions.includes('Click')) return 'unknown'
      if (conflictingState(node, 'enabled')) return 'unknown'
      const known = safeField(node, 'enabled')
      if (known === false) return 'disabled'
      if (known === true) return 'actionable'
      const readArgs = { kind: 'controls', window_id: input.window_id }
      if (await io.authorize('computer_observe', readArgs, signal) !== true || !usable(signal)) return 'unknown'
      const response = await invoke('desktop', { command: 'is', args: [target.ref, '--property', 'enabled'] }, signal)
      const data = object(response?.data)
      if (response?.ok !== true || data?.ref !== target.ref || data.property !== 'enabled' || data.applicable !== true || typeof data.result !== 'boolean') return 'unknown'
      return data.result ? 'actionable' : 'disabled'
    },
    canBatch: targets => !!batchFor(targets),
    async guardedCall(call: LogicalCall): Promise<GuardedCallResult> {
      if (call.name !== 'computer_batch' || !current || !usable(call.signal, call.deadline)) return { kind: 'stopped', reason: 'focus_or_call_invalid', delivery: 'not_sent' }
      const args = object(call.args), steps = args?.steps
      if (args?.observation_id !== current.observationId || !Array.isArray(steps) || steps.length !== call.nodeIds.length || steps.length === 0 || steps.length > 100) return { kind: 'stopped', reason: 'invalid_batch', delivery: 'not_sent' }
      const bound: BoundTarget[] = []
      for (const step of steps) {
        const action = object(step), ref = object(action?.target)
        if (action?.action !== 'click' || ref?.kind !== 'ref' || ref.observation_id !== current.observationId || typeof ref.ref !== 'string') return { kind: 'stopped', reason: 'invalid_action', delivery: 'not_sent' }
        const node = input.allowed_targets.map(scope => findScoped(current!.snapshot, scope)).find(item => item?.ref_id === ref.ref)
        if (!node || typeof node.role !== 'string' || !permitted({ id: '', role: node.role, ...(typeof node.name === 'string' ? { name: node.name } : {}), ref: ref.ref, observationId: current.observationId })) return { kind: 'stopped', reason: 'target_not_permitted', delivery: 'not_sent' }
        bound.push({ id: '', role: node.role, ...(typeof node.name === 'string' ? { name: node.name } : {}), ref: ref.ref, observationId: current.observationId })
      }
      const group = steps.length > 1 ? batchFor(bound) : undefined
      if (steps.length > 1 && !group) return { kind: 'stopped', reason: 'batch_not_permitted', delivery: 'not_sent' }
      const rebind = async (): Promise<GuardedCallResult> => {
        if (reboundCalls.has(call)) return { kind: 'stopped', reason: 'binding_stale', delivery: 'not_sent' }
        const prior = bound.map(target => {
          const scopes = input.allowed_targets.filter(scope => findScoped(current!.snapshot, scope)?.ref_id === target.ref)
          const node = scopes.length === 1 ? findScoped(current!.snapshot, scopes[0]!) : undefined
          return { scope: scopes[0], identity: node && stableIdentity(node) }
        })
        if (prior.some(item => !item.scope || !item.identity)) return { kind: 'stopped', reason: 'binding_stale', delivery: 'not_sent' }
        adjacent = undefined
        const refreshed = await observe(call.signal)
        if (refreshed.kind !== 'observed' || !usable(call.signal, call.deadline)) return { kind: 'stopped', reason: 'binding_stale', delivery: 'not_sent' }
        const updated: BoundTarget[] = []
        for (const item of prior) {
          const node = findScoped(refreshed.observation.snapshot, item.scope!)
          if (!node || stableIdentity(node) !== item.identity || typeof node.ref_id !== 'string' || typeof node.role !== 'string') return { kind: 'stopped', reason: 'binding_stale', delivery: 'not_sent' }
          const target: BoundTarget = { id: '', role: node.role, ...(typeof node.name === 'string' ? { name: node.name } : {}), ref: node.ref_id, observationId: refreshed.observation.observationId }
          if (await this.assessTarget(target, call.signal) !== 'actionable') return { kind: 'stopped', reason: 'binding_stale', delivery: 'not_sent' }
          updated.push(target)
        }
        if (new Set(updated.map(item => item.ref)).size !== updated.length) return { kind: 'stopped', reason: 'binding_stale', delivery: 'not_sent' }
        const retry: LogicalCall = { ...call, args: { observation_id: refreshed.observation.observationId, steps: updated.map(target => ({ action: 'click', target: { kind: 'ref', ref: target.ref, observation_id: target.observationId } })) } }
        reboundCalls.add(retry)
        return this.guardedCall(retry)
      }
      for (const step of steps) {
        const decision = await io.authorize('computer_click', { target: object(object(step)?.target)! }, call.signal)
        if (!usable(call.signal, call.deadline)) return { kind: 'stopped', reason: 'click_not_authorized', delivery: 'not_sent' }
        if (decision === 'stale') return rebind()
        if (decision !== true) return { kind: 'stopped', reason: 'click_not_authorized', delivery: 'not_sent' }
      }
      const batchDecision = await io.authorize('computer_batch', args, call.signal)
      if (!usable(call.signal, call.deadline)) return { kind: 'stopped', reason: 'batch_not_authorized', delivery: 'not_sent' }
      if (batchDecision === 'stale') return rebind()
      if (batchDecision !== true) return { kind: 'stopped', reason: 'batch_not_authorized', delivery: 'not_sent' }
      if (io.validateSource && (!await io.validateSource(call.signal) || !usable(call.signal, call.deadline))) return { kind: 'stopped', reason: 'plan_source_changed', delivery: 'not_sent' }
      if (io.validateAction && (!await io.validateAction(current, bound, call.signal, call.nodeIds) || !usable(call.signal, call.deadline))) return { kind: 'stopped', reason: 'action_context_changed', delivery: 'not_sent' }
      if (await focus(call.signal) !== 'confirmed' || !usable(call.signal, call.deadline) || args.observation_id !== current.observationId) return { kind: 'stopped', reason: 'pre_dispatch_state_changed', delivery: 'not_sent' }
      const freshActions: Array<{ goalIndex: number; actionIndex: number; scopeId: string; identity: string; before: string | number | boolean }> = []
      for (const [goalIndex, goal] of input.goals.entries()) if (goal.fresh_after) {
        const actionNode = findScoped(current.snapshot, goal.fresh_after)
        const actionIndex = bound.findIndex(target => target.ref === actionNode?.ref_id)
        if (actionIndex < 0) continue
        const valueNode = findScoped(current.snapshot, goal), before = valueNode && safeField(valueNode, goal.field), identity = valueNode && stableIdentity(valueNode)
        if (!current.scopeId || before === undefined || !identity) return { kind: 'stopped', reason: 'freshness_baseline_unknown', delivery: 'not_sent' }
        freshness.delete(goalIndex)
        freshActions.push({ goalIndex, actionIndex, scopeId: current.scopeId, identity, before })
      }
      if (io.reserveActions && !io.reserveActions(steps.length, call.signal)) return { kind: 'stopped', reason: 'shared_budget_exhausted', delivery: 'not_sent' }
      metrics.nativeBatches++; metrics.nativeBatchSteps += steps.length
      const result = await io.execute('computer_batch', args, call.signal)
      call.reportDelivery?.(result)
      const postFailure = (reason: string): GuardedCallResult => {
        const body = object(result)
        return Array.isArray(body?.receipts) && body.receipts.length > 0
          ? { kind: 'allowed', result: { ...body, ok: false, post_verification: reason } }
          : { kind: 'stopped', reason, delivery: 'unknown' }
      }
      if (!usable(call.signal, call.deadline)) return postFailure('post_dispatch_state_unknown')
      const receipts = object(result)?.receipts
      if (Array.isArray(receipts)) for (const fresh of freshActions) {
        const receipt = object(receipts[fresh.actionIndex])
        if (receipt?.index === fresh.actionIndex && receipt.delivery === 'delivered') freshness.set(fresh.goalIndex, { scopeId: fresh.scopeId, identity: fresh.identity, before: fresh.before, delivered: true })
      }
      // Authorize the next controls read before taking its adjacent focus sample.
      // A late approval cannot cause us to reuse a pre-approval focus check.
      if (await io.authorize('computer_observe', { kind: 'controls', window_id: input.window_id }, call.signal) !== true || !usable(call.signal, call.deadline) || await focus(call.signal) !== 'confirmed') return postFailure('post_dispatch_state_unknown')
      const after = await observe(call.signal, true, true)
      if (after.kind !== 'observed' || !usable(call.signal, call.deadline)) return postFailure('batch_effect_unavailable')
      adjacent = after.observation
      const cached = adjacent
      setTimeout(() => { if (adjacent === cached) adjacent = undefined }, 0)
      if (group) {
        if (group.effects.some(effect => { const node = findScoped(after.observation.snapshot, effect); return !node || safeField(node, effect.field) !== effect.equals })) return { kind: 'allowed', result: { ...object(result), ok: false, error: { code: 'batch_effect_unverified' } } }
      }
      return { kind: 'allowed', result }
    },
    async verifyGoal(observation, outputs, signal) {
      if (io.validateSource && (!await io.validateSource(signal) || !usable(signal))) return 'unknown'
      if (input.object_scope && !observation.scopeId) return 'unknown'
      if (!usable(signal) || !current || observation !== current || observation.snapshot !== current.snapshot || observation.scopeId !== current.scopeId || observation.windowId !== input.window_id || observation.focus !== 'confirmed') return 'unknown'
      const keys = Object.keys(outputs), permittedIds = input.allowed_outputs.map(item => item.id)
      if (keys.length !== permittedIds.length || keys.some(key => !permittedIds.includes(key))) return false
      for (const spec of input.allowed_outputs) {
        const node = findScoped(observation.snapshot, spec), actual = node && safeField(node, spec.field)
        if (actual === undefined || !Object.hasOwn(outputs, spec.id) || actual !== outputs[spec.id]) return 'unknown'
      }
      for (const [goalIndex, spec] of input.goals.entries()) {
        const node = findScoped(observation.snapshot, spec), actual = node && safeField(node, spec.field)
        if (actual === undefined) return 'unknown'
        if (spec.fresh_after) {
          const proof = freshness.get(goalIndex)
          if (!proof?.delivered || !observation.scopeId || proof.scopeId !== observation.scopeId || !node || stableIdentity(node) !== proof.identity || proof.before === actual) return false
        }
        const expected = spec.output === undefined ? spec.equals : outputs[spec.output]
        if (!scalar(expected) || actual !== expected) return false
      }
      return true
    },
  }
}
