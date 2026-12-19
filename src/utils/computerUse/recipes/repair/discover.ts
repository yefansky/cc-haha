import type { RecipeNode, RecipePlan } from '../schema.js'
import { locate, object, type Frame } from '../snapshot.js'
import type { PlanObservation } from '../runtime.js'
import { isProtectedNode } from '../protection.js'

export type Locator = RecipePlan['targets'][string]
/** Supplied by the trusted host, not inferred from a name, role or plan. */
export type SemanticEvidence = { kind: 'reversible_navigation' | 'goal_action'; contractId: string; effectTarget: Locator; effect: Extract<RecipeNode, { kind: 'click' }>['effect'] }
export type Candidate = { target: Locator; semantic: SemanticEvidence }
export type Discovery = { kind: 'ready'; candidates: Candidate[] } | { kind: 'unknown'; reason: string }
type Options = { signal: AbortSignal; deadline: number; now: () => number; allowedRoles: readonly string[]; limit?: number }

/** Enumerate only live, uniquely bound controls; no action is dispatched here. */
export async function discoverCandidates(observation: PlanObservation, classify: (target: Locator, signal: AbortSignal) => Promise<SemanticEvidence | undefined>, options: Options): Promise<Discovery> {
  const { signal, deadline, now } = options, limit = options.limit ?? 3
  const stopped = () => signal.aborted || !Number.isFinite(now()) || now() >= deadline
  if (stopped()) return { kind: 'unknown', reason: 'cancelled_or_budget' }
  if (!options.allowedRoles.length || options.allowedRoles.length > 16 || options.allowedRoles.some(role => typeof role !== 'string' || !role || role.length > 64)) return { kind: 'unknown', reason: 'invalid_allowed_roles' }
  const allowedRoles = new Set(options.allowedRoles.map(role => role.toLowerCase()))
  const snap = object(observation.snapshot), tree = object(snap?.tree)
  if (!Number.isInteger(limit) || limit < 1 || limit > 3 || observation.focus !== 'confirmed' || !snap || !tree || snap.complete !== true || object(snap.window)?.id !== observation.windowId || typeof snap.snapshot_id !== 'string' || typeof snap.ref_count !== 'number' || snap.ref_count < 1) return { kind: 'unknown', reason: 'observation_incomplete' }
  const pending: Array<{ node: Record<string, unknown>; ancestors: Record<string, unknown>[]; protected: boolean; depth: number }> = [{ node: tree, ancestors: [], protected: false, depth: 0 }]
  const targets: Locator[] = []; const refs = new Set<string>(); let count = 0
  const safeLabel = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256
  const locator = (node: Record<string, unknown>) => {
    const native = object(node.native_id)
    if (!safeLabel(node.role)) return undefined
    if (native?.kind === 'automation_id' && safeLabel(native.value)) return { role: node.role, automationId: native.value }
    return safeLabel(node.name) ? { role: node.role, name: node.name } : undefined
  }
  while (pending.length) {
    if (stopped()) return { kind: 'unknown', reason: 'cancelled_or_budget' }
    const item = pending.pop()!, n = item.node
    if (++count > 20000 || item.depth > 128) return { kind: 'unknown', reason: 'observation_limit' }
    const protectedNode = item.protected || isProtectedNode(n)
    if (n.ref_id !== undefined) {
      if (typeof n.ref_id !== 'string' || !n.ref_id.startsWith(`@${snap.snapshot_id}:`) || !/^e[0-9]+$/.test(n.ref_id.slice(String(snap.snapshot_id).length + 2)) || refs.has(n.ref_id)) return { kind: 'unknown', reason: 'invalid_references' }
      refs.add(n.ref_id)
    }
    if (n.subtree_truncated === true || (n.children !== undefined && !Array.isArray(n.children)) || (typeof n.children_count === 'number' && n.children_count > (Array.isArray(n.children) ? n.children.length : 0))) return { kind: 'unknown', reason: 'observation_incomplete' }
    const current = locator(n)
    if (!protectedNode && typeof n.ref_id === 'string' && current && allowedRoles.has(current.role.toLowerCase())) {
      const parent = [...item.ancestors].reverse().map(locator).find(Boolean)
      if (parent) targets.push({ within: parent, ...current })
    }
    if (Array.isArray(n.children)) for (const child of n.children) {
      const value = object(child)
      if (!value) return { kind: 'unknown', reason: 'observation_incomplete' }
      pending.push({ node: value, ancestors: [...item.ancestors, n], protected: protectedNode, depth: item.depth + 1 })
    }
  }
  if (refs.size !== snap.ref_count) return { kind: 'unknown', reason: 'reference_count_mismatch' }
  if (targets.length > 64) return { kind: 'unknown', reason: 'candidate_scan_limit' }
  const candidates: Candidate[] = []
  for (const target of targets) {
    if (stopped()) return { kind: 'unknown', reason: 'cancelled_or_budget' }
    const frame: Frame = { plan: { inputs: {}, outputs: {}, targets: { candidate: target }, entry: 'done', nodes: {} }, inputs: {}, outputs: {}, baselines: new Map() }
    if (locate(observation, frame, 'candidate').state !== 'found') continue
    const controller = new AbortController()
    const result = await new Promise<{ kind: 'ok'; value: SemanticEvidence | undefined } | { kind: 'stop' }>(resolve => {
      let done = false
      const finish = (value: { kind: 'ok'; value: SemanticEvidence | undefined } | { kind: 'stop' }) => { if (done) return; done = true; if (value.kind === 'stop') controller.abort(); clearTimeout(timer); signal.removeEventListener('abort', abort); resolve(value) }
      const abort = () => finish({ kind: 'stop' })
      const timer = setTimeout(abort, Math.max(0, deadline - now()))
      signal.addEventListener('abort', abort, { once: true })
      if (stopped()) { abort(); return }
      Promise.resolve().then(() => classify(target, controller.signal)).then(value => finish({ kind: 'ok', value }), abort)
    })
    if (result.kind !== 'ok' || stopped()) return { kind: 'unknown', reason: 'semantic_contract_unavailable' }
    const semantic = result.value
    if (!semantic) continue
    if (!['reversible_navigation', 'goal_action'].includes(semantic.kind) || !/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(semantic.contractId)) return { kind: 'unknown', reason: 'invalid_semantic_contract' }
    candidates.push({ target, semantic })
    if (candidates.length > limit) return { kind: 'unknown', reason: 'candidate_ambiguity' }
  }
  return { kind: 'ready', candidates }
}
