import type { RecipeNode, RecipePlan } from './schema.js'
import type { PlanObservation } from './runtime.js'
import { isProtectedNode } from './protection.js'

export type RecordValue = Record<string, unknown>
export type Scalar = string | number | boolean
export type Predicate = Extract<RecipeNode, { kind: 'branch' }>['condition']
export type Frame = { plan: RecipePlan; inputs: Record<string, Scalar>; outputs: Record<string, unknown>; baselines: Map<string, { identity: string; scopeId: string; value: Scalar }> }
export type Located = { state: 'found'; node: RecordValue; identity?: string } | { state: 'missing' | 'unknown' }
export const object = (v: unknown): RecordValue | undefined => v && typeof v === 'object' && !Array.isArray(v) ? v as RecordValue : undefined
export const scalar = (v: unknown): v is Scalar => typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))

export function resolveValue(value: unknown, frame: Frame): Scalar | undefined {
  const item = object(value)
  if (!item) return undefined
  if (Object.hasOwn(item, 'literal')) return scalar(item.literal) ? item.literal : undefined
  return typeof item.input === 'string' && Object.hasOwn(frame.inputs, item.input) ? frame.inputs[item.input] : undefined
}

export function locate(observation: PlanObservation, frame: Frame, targetId: string): Located {
  const target = Object.hasOwn(frame.plan.targets, targetId) ? frame.plan.targets[targetId] : undefined
  const snap = object(observation.snapshot)
  const win = object(snap?.window)
  const tree = object(snap?.tree)
  if (!target || !snap || !tree || win?.id !== observation.windowId || snap.complete !== true || typeof snap.snapshot_id !== 'string' || typeof snap.ref_count !== 'number' || !Number.isSafeInteger(snap.ref_count) || snap.ref_count < 0) return { state: 'unknown' }
  const zeroRefs = snap.ref_count === 0
  if (zeroRefs && (!Array.isArray(tree.children) || tree.children.length === 0)) return { state: 'unknown' }
  const nameOf = (value: string | { input: string } | undefined): string | undefined => typeof value === 'string' ? value : value && typeof frame.inputs[value.input] === 'string' ? frame.inputs[value.input] as string : undefined
  const parentName = nameOf(target.within.name), targetName = nameOf(target.name)
  if ((target.within.name && !parentName) || (target.name && !targetName)) return { state: 'unknown' }
  const matches = (node: RecordValue, role: string, name: string | undefined, nativeId: string | undefined) => {
    const identifier = object(node.native_id)
    return typeof node.role === 'string' && node.role.toLowerCase() === role.toLowerCase()
      && (name === undefined || node.name === name) && (nativeId === undefined || (identifier?.kind === 'automation_id' && identifier.value === nativeId))
  }
  const pending: Array<{ node: RecordValue; parents: RecordValue[]; depth: number; protected: boolean }> = [{ node: tree, parents: [], depth: 0, protected: false }]
  const found: RecordValue[] = []; let incomplete = false; let count = 0; let parentCount = 0; let protectedMatch = false; let stableParent = false
  const refs = new Set<string>()
  const idsByParent = new WeakMap<object, Set<string>>()
  while (pending.length) {
    const current = pending.pop()!
    if (++count > 20000 || current.depth > 128) return { state: 'unknown' }
    const children = current.node.children
    const role = typeof current.node.role === 'string' ? current.node.role.toLowerCase() : ''
    const protectedNode = current.protected || isProtectedNode(current.node)
    const ref = current.node.ref_id
    if (ref !== undefined) {
      const prefix = `@${snap.snapshot_id}:`
      if (typeof ref !== 'string' || !ref.startsWith(prefix) || !/^e[0-9]+$/.test(ref.slice(prefix.length)) || refs.has(ref)) incomplete = true
      else refs.add(ref)
    }
    const native = object(current.node.native_id)
    const parent = current.parents.at(-1)
    if (parent && typeof native?.kind === 'string' && typeof native.value === 'string') {
      const ids = idsByParent.get(parent) ?? new Set<string>()
      const identity = `${native.kind}\0${native.value}`
      if (ids.has(identity)) incomplete = true
      ids.add(identity); idsByParent.set(parent, ids)
    }
    if (current.node.subtree_truncated === true || (children !== undefined && !Array.isArray(children))) incomplete = true
    if (typeof current.node.children_count === 'number' && current.node.children_count > (Array.isArray(children) ? children.length : 0)) incomplete = true
    if (matches(current.node, target.within.role, parentName, target.within.automationId)) {
      parentCount++
      const id = object(current.node.native_id)
      if ((current.node === tree && role === 'window') || (id?.kind === 'automation_id' && typeof id.value === 'string' && id.value.length > 0)) stableParent = true
      if (protectedNode) protectedMatch = true
    }
    const within = current.parents.some(parent => matches(parent, target.within.role, parentName, target.within.automationId))
    if (protectedNode && within && role === target.role.toLowerCase()) protectedMatch = true
    if (matches(current.node, target.role, targetName, target.automationId)
      && within && !protectedNode) found.push(current.node)
    if (Array.isArray(children)) for (const child of children) {
      const node = object(child)
      if (!node) { incomplete = true; continue }
      pending.push({ node, parents: [...current.parents, current.node], depth: current.depth + 1, protected: protectedNode })
    }
  }
  if (incomplete || refs.size !== snap.ref_count || protectedMatch || parentCount !== 1 || found.length > 1 || (zeroRefs && !stableParent)) return { state: 'unknown' }
  if (!found.length) return { state: zeroRefs ? 'unknown' : 'missing' }
  const native = object(found[0]!.native_id)
  if (zeroRefs && (native?.kind !== 'automation_id' || typeof native.value !== 'string' || !native.value)) return { state: 'unknown' }
  const identity = typeof native?.kind === 'string' && typeof native.value === 'string' ? `${observation.windowId}:${native.kind}:${native.value}` : undefined
  return { state: 'found', node: found[0]!, ...(identity ? { identity } : {}) }
}

export function fieldValue(located: Located, field: string): Scalar | undefined {
  if (field === 'exists') return located.state === 'unknown' ? undefined : located.state === 'found'
  if (located.state !== 'found') return undefined
  if (field === 'name' || field === 'value') return scalar(located.node[field]) ? located.node[field] as Scalar : undefined
  const states = Array.isArray(located.node.states) ? located.node.states : []
  const positive: Record<string, string> = { enabled: 'enabled', selected: 'selected', expanded: 'expanded' }
  const negative: Record<string, string> = { enabled: 'disabled', selected: 'unselected', expanded: 'collapsed' }
  const positiveState = states.includes(positive[field]), negativeState = states.includes(negative[field])
  const explicit = located.node[field]
  if (positiveState && negativeState) return undefined
  if (typeof explicit === 'boolean' && ((explicit && negativeState) || (!explicit && positiveState))) return undefined
  if (typeof explicit === 'boolean') return explicit
  if (positiveState) return true
  if (negativeState) return false
  return undefined
}

export function evaluate(predicate: Predicate, frame: Frame, observation: PlanObservation): boolean | 'unknown' {
  const located = locate(observation, frame, predicate.target)
  const current = fieldValue(located, predicate.field)
  if (current === undefined) return 'unknown'
  if ('changedSince' in predicate) {
    const baseline = frame.baselines.get(`${predicate.changedSince}:${predicate.target}:${predicate.field}`)
    return baseline && located.state === 'found' && located.identity && baseline.identity === located.identity && observation.scopeId && baseline.scopeId === observation.scopeId ? current !== baseline.value : 'unknown'
  }
  if ('contains' in predicate) {
    const expected = resolveValue(predicate.contains, frame)
    return typeof current === 'string' && typeof expected === 'string' && expected.length > 0 ? current.includes(expected) : 'unknown'
  }
  if (!('equals' in predicate)) return 'unknown'
  const expected = resolveValue(predicate.equals, frame)
  return expected === undefined ? 'unknown' : current === expected
}
