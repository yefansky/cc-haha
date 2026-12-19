import type { RecipeNode, RecipePlan } from './schema.js'
import { validateExperience, validateRecipe } from './validate.js'
import { practiceFailureSchema, practiceLessonSchema, practiceScopeSchema, type PracticeFailure, type PracticeLesson, type PracticeScope } from './library/schema.js'

export type OutlineOptions = { planId?: string; subplanId?: string; nodeId?: string; offset?: number; limit?: number; maxBytes?: number; allowedStableIds?: readonly string[]; history?: { scope: PracticeScope; lessons: readonly PracticeLesson[]; failures?: readonly PracticeFailure[]; truncated?: boolean } }
const roles = new Set(['window', 'pane', 'group', 'toolbar', 'menu', 'menuitem', 'button', 'text', 'tab', 'tabitem', 'list', 'listitem', 'checkbox', 'combobox', 'radiobutton', 'image', 'document', 'table', 'row', 'cell'])
const role = (value: string) => roles.has(value.toLowerCase()) ? value.toLowerCase() : 'other'
const op = (predicate: Extract<RecipeNode, { kind: 'branch' }>['condition']) => {
  if ('changedSince' in predicate) return { target: predicate.target, field: predicate.field, comparison: 'changed_since', action: predicate.changedSince }
  if ('contains' in predicate) return { target: predicate.target, field: predicate.field, comparison: 'contains', valueSource: predicate.contains && 'input' in predicate.contains ? 'input' : 'literal' }
  return { target: predicate.target, field: predicate.field, comparison: 'equals', valueSource: 'equals' in predicate && predicate.equals && 'input' in predicate.equals ? 'input' : 'literal' }
}
function target(plan: RecipePlan, id: string, allowed: Set<string>) {
  const entry = plan.targets[id]
  if (!entry) return { id, unavailable: true }
  return { id, role: role(entry.role), parentRole: role(entry.within.role), nameSource: typeof entry.name === 'object' ? 'input' : entry.name ? 'redacted' : 'none',
    ...(entry.automationId && allowed.has(entry.automationId) ? { automationId: entry.automationId } : {}),
    ...(entry.within.automationId && allowed.has(entry.within.automationId) ? { parentAutomationId: entry.within.automationId } : {}) }
}
function summarize(plan: RecipePlan, id: string, node: RecipeNode, allowed: Set<string>) {
  const incoming: Array<{ from: string; when: string }> = []
  for (const [from, parent] of Object.entries(plan.nodes)) {
    const edges: Array<[string, string]> = parent.kind === 'branch' ? [['true', parent.whenTrue], ['false', parent.whenFalse], ['unknown', parent.whenUnknown]]
      : parent.kind === 'wait' ? [['ready', parent.onReady], ['timeout', parent.onTimeout], ['unknown', parent.onUnknown]]
        : parent.kind === 'finish' ? [] : [['next', parent.next]]
    for (const [when, to] of edges) if (to === id) incoming.push({ from, when })
  }
  const common = { id, kind: node.kind, incoming: incoming.slice(0, 16), incomingTruncated: incoming.length > 16 }
  if (node.kind === 'observe') return { ...common, next: node.next }
  if (node.kind === 'branch') return { ...common, target: target(plan, node.condition.target, allowed), condition: op(node.condition), whenTrue: node.whenTrue, whenFalse: node.whenFalse, whenUnknown: node.whenUnknown }
  if (node.kind === 'click') return { ...common, target: target(plan, node.target, allowed), effect: op(node.effect), next: node.next }
  if (node.kind === 'independentGroup') return { ...common, actions: node.actions.map(action => ({ target: target(plan, action.target, allowed), effect: op(action.effect) })), verify: node.verify.map(op), next: node.next }
  if (node.kind === 'wait') return { ...common, conditions: node.all.map(op), timeoutMs: node.timeoutMs, ...(node.earliest ? { earliest: node.earliest } : {}), onReady: node.onReady, onTimeout: node.onTimeout, onUnknown: node.onUnknown }
  if (node.kind === 'read') return { ...common, target: target(plan, node.target, allowed), field: node.field, output: node.output, next: node.next }
  if (node.kind === 'call') return { ...common, subplan: node.plan, inputIds: Object.keys(node.args), outputIds: Object.keys(node.outputs), next: node.next }
  return { ...common, outcome: node.outcome, verify: node.verify.map(op) }
}

/** Untrusted names, literal values and descriptions never enter this result. */
export function outlineRecipe(input: unknown, options: OutlineOptions = {}) {
  const checked = validateRecipe(input)
  if (!checked.ok) return { ok: false as const, error: 'invalid_plan' }
  const offset = options.offset ?? 0, limit = options.limit ?? 20, maxBytes = options.maxBytes ?? 8192
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50 || !Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > 16384 || (options.allowedStableIds?.length ?? 0) > 128) return { ok: false as const, error: 'invalid_options' }
  if (options.planId && options.subplanId) return { ok: false as const, error: 'invalid_options' }
  const planId = options.subplanId ?? options.planId ?? 'root'
  const isRoot = !options.subplanId && planId === 'root'
  const plan = isRoot ? checked.recipe.root : Object.hasOwn(checked.recipe.subplans, planId) ? checked.recipe.subplans[planId] : undefined
  if (!plan || (options.nodeId && !Object.hasOwn(plan.nodes, options.nodeId))) return { ok: false as const, error: 'plan_or_node_not_found' }
  const inputs = Object.entries(plan.inputs).slice(0, 16).map(([id, spec]) => ({ id, type: spec.type, hasEnum: !!('enum' in spec && spec.enum) }))
  const outputs = Object.entries(plan.outputs).slice(0, 16).map(([id, type]) => ({ id, type }))
  const base = { ok: true as const, planId, planScope: isRoot ? 'root' as const : 'subplan' as const, entry: plan.entry, inputs, inputsTruncated: Object.keys(plan.inputs).length > 16, outputs, outputsTruncated: Object.keys(plan.outputs).length > 16, historyTruncated: options.history?.truncated === true }
  const size = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength
  if (size({ ...base, items: [], truncated: true, nextOffset: offset }) > maxBytes) return { ok: false as const, error: 'metadata_exceeds_limit' }
  const allowed = new Set(options.allowedStableIds ?? [])
  const history: PracticeLesson[] = []
  const failures: PracticeFailure[] = []
  if (options.history) {
    const scope = practiceScopeSchema.safeParse(options.history.scope)
    if (!scope.success || options.history.lessons.length > 50 || (options.history.failures?.length ?? 0) > 256) return { ok: false as const, error: 'invalid_history' }
    for (const value of options.history.lessons) {
      const lesson = practiceLessonSchema.safeParse(value)
      if (!lesson.success || JSON.stringify(lesson.data.scope) !== JSON.stringify(scope.data) || lesson.data.planId !== checked.recipe.id) return { ok: false as const, error: 'invalid_history' }
      history.push(lesson.data)
    }
    for (const value of options.history.failures ?? []) {
      const failure = practiceFailureSchema.safeParse(value)
      if (!failure.success || JSON.stringify(failure.data.scope) !== JSON.stringify(scope.data) || failure.data.planId !== checked.recipe.id || !Object.hasOwn(checked.recipe.root.nodes, failure.data.nodeId)) return { ok: false as const, error: 'invalid_history' }
      failures.push(failure.data)
    }
  }
  const all = options.nodeId ? [[options.nodeId, plan.nodes[options.nodeId]!]] as Array<[string, RecipeNode]> : Object.entries(plan.nodes)
  const items: ReturnType<typeof summarize>[] = []
  let cursor = Math.min(offset, all.length)
  while (cursor < all.length && items.length < limit) {
    const [id, node] = all[cursor]!
    const summary = summarize(plan, id, node, allowed)
    const verifiedEffects = isRoot ? history.filter(item => item.terminal === 'verified').flatMap(item => item.events).filter(event => event.nodeId === id && event.kind === 'action' && event.result === 'verified').length : 0
    const verifiedRuns = isRoot ? history.filter(item => item.terminal === 'verified' && item.events.some(event => event.nodeId === id)).length : 0
    const missingTargetCount = isRoot ? failures.filter(item => item.nodeId === id && item.reason === 'target_missing').reduce((sum, item) => Math.min(1000000, sum + item.count), 0) : 0
    const candidate = { ...summary, history: { planned: true, current: 'not_checked' as const, verifiedEffects, verifiedRuns, missingTargetCount } }
    const next = cursor + 1, truncated = next < all.length
    const probe = { ...base, items: [...items, candidate], truncated, nextOffset: truncated ? next : null }
    if (size(probe) > maxBytes) break
    items.push(candidate); cursor++
  }
  if (!items.length && cursor < all.length) return { ok: false as const, error: 'item_exceeds_limit' }
  const result = { ...base, items, truncated: cursor < all.length, nextOffset: cursor < all.length ? cursor : null }
  return size(result) <= maxBytes ? result : { ok: false as const, error: 'metadata_exceeds_limit' }
}

/** Experience remains an untrusted hint about an already-existing branch. */
export function outlineExperienceHint(planInput: unknown, experienceInput: unknown, layout?: string) {
  const plan = validateRecipe(planInput), experience = validateExperience(experienceInput)
  if (!plan.ok || !experience.ok) return { ok: false as const, reason: 'invalid_document' }
  const hint = experience.experience
  if (hint.appliesTo.treeId !== plan.recipe.id || hint.appliesTo.treeRevision !== plan.recipe.revision || hint.appliesTo.app !== plan.recipe.appliesTo.app) return { ok: true as const, matches: false, reason: 'plan_identity_mismatch' }
  if (!layout || layout !== hint.when.toolbarLayout) return { ok: true as const, matches: false, reason: layout ? 'layout_mismatch' : 'layout_unknown' }
  const node = plan.recipe.root.nodes[hint.appliesTo.nodeId]
  if (!node || node.kind !== 'branch' || ![node.whenTrue, node.whenFalse, node.whenUnknown].includes(hint.preferExistingBranch)) return { ok: true as const, matches: false, reason: 'existing_branch_not_found' }
  return { ok: true as const, matches: true, nodeId: hint.appliesTo.nodeId, suggestedBranch: hint.preferExistingBranch, authority: 'hint_only' as const }
}
