import { experienceSchema, recipeSchema, type Recipe, type RecipeNode, type RecipePlan, type StandaloneExperience } from './schema.js'

export type RecipeIssue = { path: string; message: string }
export type RecipeValidation = { ok: true; recipe: Recipe; cost: { nodes: number; actions: number } } | { ok: false; issues: RecipeIssue[] }
export type ExperienceValidation = { ok: true; experience: StandaloneExperience } | { ok: false; issues: RecipeIssue[] }
const forbidden = new Set(['__proto__', 'prototype', 'constructor'])

// Reject hostile/non-JSON objects before Zod or JSON.stringify can invoke getters.
function checkData(value: unknown): RecipeIssue[] {
  const pending: Array<{ value: unknown; path: string; depth: number }> = [{ value, path: '$', depth: 0 }]
  const seen = new Set<object>()
  let count = 0
  let bytes = 0
  while (pending.length) {
    const item = pending.pop()!
    if (++count > 20000 || item.depth > 32) return [{ path: item.path, message: 'Input exceeds structural limits' }]
    if (typeof item.value === 'number' && !Number.isFinite(item.value)) return [{ path: item.path, message: 'Non-finite number' }]
    if (typeof item.value === 'string') {
      bytes += new TextEncoder().encode(item.value).byteLength
      if (bytes > 262144) return [{ path: item.path, message: 'Input exceeds byte limit' }]
    }
    if (item.value === null || ['string', 'boolean', 'number'].includes(typeof item.value)) continue
    if (typeof item.value !== 'object') return [{ path: item.path, message: 'Only JSON data is allowed' }]
    const object = item.value as object
    if (seen.has(object)) return [{ path: item.path, message: 'Repeated or cyclic object' }]
    seen.add(object)
    const proto = Object.getPrototypeOf(object)
    if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) return [{ path: item.path, message: 'Non-JSON object' }]
    if (Object.getOwnPropertySymbols(object).length) return [{ path: item.path, message: 'Symbol keys are not allowed' }]
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(object))) {
      if (Array.isArray(object) && key === 'length') continue
      if (Array.isArray(object) && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= object.length)) return [{ path: item.path, message: 'Invalid array property' }]
      if (forbidden.has(key) || !('value' in descriptor) || !descriptor.enumerable) return [{ path: `${item.path}.${key}`, message: 'Unsafe property' }]
      bytes += new TextEncoder().encode(key).byteLength
      if (bytes > 262144) return [{ path: item.path, message: 'Input exceeds byte limit' }]
      pending.push({ value: descriptor.value, path: `${item.path}.${key}`, depth: item.depth + 1 })
    }
    if (Array.isArray(object) && Object.keys(object).length !== object.length) return [{ path: item.path, message: 'Sparse array' }]
  }
  return []
}

function successors(node: RecipeNode): string[] {
  if (node.kind === 'finish') return []
  if (node.kind === 'branch') return [node.whenTrue, node.whenFalse, node.whenUnknown]
  if (node.kind === 'wait') return [node.onReady, node.onTimeout, node.onUnknown]
  return [node.next]
}

/** Validate one portable hint without constructing or running a plan. */
export function validateExperience(value: unknown): ExperienceValidation {
  let unsafe: RecipeIssue[]
  try { unsafe = checkData(value) } catch { return { ok: false, issues: [{ path: '$', message: 'Invalid data object' }] } }
  if (unsafe.length) return { ok: false, issues: unsafe }
  if (new TextEncoder().encode(JSON.stringify(value)).byteLength > 262144) return { ok: false, issues: [{ path: '$', message: 'Input exceeds byte limit' }] }
  const parsed = experienceSchema.safeParse(value)
  return parsed.success ? { ok: true, experience: parsed.data }
    : { ok: false, issues: parsed.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })) }
}

/** Pure validation only; no file access, desktop connection, or permission grant. */
export function validateRecipe(value: unknown): RecipeValidation {
  let unsafe: RecipeIssue[]
  try { unsafe = checkData(value) } catch { return { ok: false, issues: [{ path: '$', message: 'Invalid data object' }] } }
  if (unsafe.length) return { ok: false, issues: unsafe }
  if (new TextEncoder().encode(JSON.stringify(value)).byteLength > 262144) return { ok: false, issues: [{ path: '$', message: 'Input exceeds byte limit' }] }
  const parsed = recipeSchema.safeParse(value)
  if (!parsed.success) return { ok: false, issues: parsed.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })) }
  const recipe = parsed.data
  const issues: RecipeIssue[] = []
  const plans: Record<string, RecipePlan> = { root: recipe.root, ...recipe.subplans }
  const needed = new Set<Recipe['requires'][number]>()
  if (Object.hasOwn(recipe.subplans, 'root')) issues.push({ path: 'subplans.root', message: 'root is reserved' })
  if (Object.keys(plans).length > 64) issues.push({ path: 'subplans', message: 'Too many plans' })
  const fail = (path: string, message: string) => issues.push({ path, message })
  for (const [planName, plan] of Object.entries(plans)) {
    const base = planName === 'root' ? 'root' : `subplans.${planName}`
    const nodeIds = Object.keys(plan.nodes)
    if (!nodeIds.length || nodeIds.length > 256) fail(`${base}.nodes`, 'Plan must have 1–256 nodes')
    if (Object.keys(plan.targets).length > 256 || Object.keys(plan.inputs).length > 64 || Object.keys(plan.outputs).length > 64) fail(base, 'Plan declarations exceed limits')
    if (!Object.hasOwn(plan.nodes, plan.entry)) fail(`${base}.entry`, 'Entry does not exist')
    for (const [targetId, target] of Object.entries(plan.targets)) {
      for (const name of [target.name, target.within.name]) {
        if (typeof name === 'object' && (!Object.hasOwn(plan.inputs, name.input) || plan.inputs[name.input]?.type !== 'string')) fail(`${base}.targets.${targetId}`, 'Locator name needs a declared string input')
      }
    }
    const checkPredicate = (predicate: Extract<RecipeNode, { kind: 'branch' }>['condition'], path: string) => {
      if (!Object.hasOwn(plan.targets, predicate.target)) fail(path, 'Unknown target')
      if ('changedSince' in predicate) {
        const origin = Object.hasOwn(plan.nodes, predicate.changedSince) ? plan.nodes[predicate.changedSince] : undefined
        if (!origin || (origin.kind !== 'click' && origin.kind !== 'independentGroup')) fail(path, 'Changed-since requires an action node')
        return
      }
      if ('contains' in predicate) {
        if (!predicate.contains) { fail(path, 'Missing comparison value'); return }
        const valueType = 'input' in predicate.contains ? (Object.hasOwn(plan.inputs, predicate.contains.input) ? plan.inputs[predicate.contains.input]?.type : undefined) : typeof predicate.contains.literal
        if (valueType !== 'string') fail(path, 'Contains requires a declared string value')
        if ('literal' in predicate.contains && predicate.contains.literal === '') fail(path, 'Contains requires a nonempty string')
        return
      }
      if (!('equals' in predicate) || !predicate.equals) { fail(path, 'Missing comparison value'); return }
      const booleanField = ['exists', 'enabled', 'selected', 'expanded'].includes(predicate.field)
      const valueType = 'input' in predicate.equals ? (Object.hasOwn(plan.inputs, predicate.equals.input) ? plan.inputs[predicate.equals.input]?.type : undefined) : typeof predicate.equals.literal
      if (!valueType) fail(path, 'Unknown input')
      else if (booleanField && valueType !== 'boolean') fail(path, 'Field requires a boolean value')
      else if (predicate.field === 'name' && valueType !== 'string') fail(path, 'Name requires a string value')
    }
    for (const [nodeId, node] of Object.entries(plan.nodes)) {
      const path = `${base}.nodes.${nodeId}`
      if (node.kind === 'observe' || ['branch', 'wait', 'read', 'click', 'independentGroup', 'finish'].includes(node.kind)) needed.add('controls.observe')
      if (node.kind === 'click' || node.kind === 'independentGroup') needed.add('controls.click')
      if (node.kind === 'wait') needed.add('condition.wait')
      if (node.kind === 'wait' && node.earliest && (node.earliest.delayMs > recipe.limits.totalMs || (node.earliest.from === 'wait_start' && node.earliest.delayMs > node.timeoutMs))) fail(path, 'Earliest check exceeds its time budget')
      if (['branch', 'wait', 'read', 'click', 'independentGroup', 'finish'].includes(node.kind)) needed.add('controls.read')
      for (const next of successors(node)) if (!Object.hasOwn(plan.nodes, next)) fail(path, `Unknown successor ${next}`)
      if (node.kind === 'branch') checkPredicate(node.condition, `${path}.condition`)
      if (node.kind === 'wait') for (const p of node.all) checkPredicate(p, `${path}.all`)
      if (node.kind === 'click') {
        if (!Object.hasOwn(plan.targets, node.target)) fail(path, 'Unknown click target')
        checkPredicate(node.effect, `${path}.effect`)
      }
      if (node.kind === 'independentGroup') {
        const distinctTargets = new Set(node.actions.map(action => action.target))
        if (distinctTargets.size !== node.actions.length) fail(path, 'Group targets must be distinct')
        for (const action of node.actions) {
          if (!Object.hasOwn(plan.targets, action.target)) fail(path, 'Unknown click target')
          checkPredicate(action.effect, `${path}.effect`)
        }
        for (const p of node.verify) checkPredicate(p, `${path}.verify`)
      }
      if (node.kind === 'finish') {
        if (node.outcome === 'success' && !node.verify.length) fail(path, 'Success needs a verifiable condition')
        for (const p of node.verify) checkPredicate(p, `${path}.verify`)
      }
      if (node.kind === 'read') {
        if (!Object.hasOwn(plan.targets, node.target)) fail(path, 'Unknown read target')
        const expected = ['exists', 'enabled', 'selected', 'expanded'].includes(node.field) ? 'boolean' : node.field === 'name' ? 'string' : undefined
        if (!Object.hasOwn(plan.outputs, node.output)) fail(path, 'Unknown output')
        else if (expected && plan.outputs[node.output] !== expected) fail(path, 'Read output type mismatch')
      }
      if (node.kind === 'call') {
        const child = Object.hasOwn(recipe.subplans, node.plan) ? recipe.subplans[node.plan] : undefined
        if (!child) { fail(path, 'Unknown subplan'); continue }
        for (const [key, arg] of Object.entries(node.args)) {
          const childInput = Object.hasOwn(child.inputs, key) ? child.inputs[key] : undefined
          if (!childInput) { fail(path, `Unknown child input ${key}`); continue }
          const parentInput = 'input' in arg && Object.hasOwn(plan.inputs, arg.input) ? plan.inputs[arg.input] : undefined
          const actual = 'input' in arg ? parentInput?.type : typeof arg.literal
          if (!actual || (childInput.type === 'integer' ? actual !== 'integer' && !('literal' in arg && typeof arg.literal === 'number' && Number.isInteger(arg.literal)) : childInput.type === 'number' ? actual !== 'number' && actual !== 'integer' : childInput.type !== actual)) fail(path, `Child input ${key} has incompatible type`)
          if ('literal' in arg && childInput.type === 'string' && childInput.enum && (typeof arg.literal !== 'string' || !childInput.enum.includes(arg.literal))) fail(path, `Child input ${key} is outside its enum`)
          if ('literal' in arg && childInput.type === 'integer' && childInput.enum && (typeof arg.literal !== 'number' || !childInput.enum.includes(arg.literal))) fail(path, `Child input ${key} is outside its enum`)
          if (parentInput && childInput.type === 'string' && childInput.enum && (parentInput.type !== 'string' || !parentInput.enum || parentInput.enum.some(v => !childInput.enum!.includes(v)))) fail(path, `Child input ${key} enum is not covered`)
          if (parentInput && childInput.type === 'integer' && childInput.enum && (parentInput.type !== 'integer' || !parentInput.enum || parentInput.enum.some(v => !childInput.enum!.includes(v)))) fail(path, `Child input ${key} enum is not covered`)
        }
        for (const key of Object.keys(child.inputs)) if (!Object.hasOwn(node.args, key)) fail(path, `Missing child input ${key}`)
        for (const [childOutput, parentOutput] of Object.entries(node.outputs)) {
          if (!Object.hasOwn(child.outputs, childOutput) || !Object.hasOwn(plan.outputs, parentOutput) || child.outputs[childOutput] !== plan.outputs[parentOutput]) fail(path, `Invalid output mapping ${childOutput}`)
        }
        for (const key of Object.keys(child.outputs)) if (!Object.hasOwn(node.outputs, key)) fail(path, `Missing child output mapping ${key}`)
      }
    }
    // Reachability and cycle detection are iterative to bound call-stack usage.
    const colors = new Map<string, number>(); const stack: Array<[string, boolean]> = [[plan.entry, false]]
    while (stack.length) {
      const [id, exit] = stack.pop()!; if (!Object.hasOwn(plan.nodes, id)) continue
      if (exit) { colors.set(id, 2); continue }
      if (colors.get(id) === 1) { fail(`${base}.nodes.${id}`, 'Node cycle is not supported'); continue }
      if (colors.get(id) === 2) continue
      colors.set(id, 1); stack.push([id, true]); for (const next of successors(plan.nodes[id]!)) stack.push([next, false])
    }
    for (const id of nodeIds) if (!colors.has(id)) fail(`${base}.nodes.${id}`, 'Unreachable node')
    if (!nodeIds.some(id => plan.nodes[id]?.kind === 'finish')) fail(base, 'Plan has no terminal node')
    // Definite assignment: each successful terminal must receive every declared output on every path.
    if (!issues.length) {
      const predecessors = new Map(nodeIds.map(id => [id, new Set<string>()]))
      for (const [id, node] of Object.entries(plan.nodes)) for (const next of successors(node)) predecessors.get(next)?.add(id)
      const order = nodeIds.filter(id => predecessors.get(id)!.size === 0)
      const remaining = new Map(nodeIds.map(id => [id, predecessors.get(id)!.size]))
      const assigned = new Map<string, Set<string>>()
      for (let i = 0; i < order.length; i++) {
        const id = order[i]!, node = plan.nodes[id]!, preds = [...predecessors.get(id)!]
        const values = new Set(preds.length ? assigned.get(preds[0]!) : [])
        for (const pred of preds.slice(1)) for (const key of values) if (!assigned.get(pred)?.has(key)) values.delete(key)
        if (node.kind === 'click' || node.kind === 'independentGroup') values.add(`@${id}`)
        const predicates = node.kind === 'branch' ? [node.condition] : node.kind === 'wait' ? node.all
          : node.kind === 'click' ? [node.effect]
            : node.kind === 'independentGroup' ? [...node.actions.map(a => a.effect), ...node.verify]
              : node.kind === 'finish' ? node.verify : []
        for (const predicate of predicates) if ('changedSince' in predicate && !values.has(`@${predicate.changedSince}`)) fail(`${base}.nodes.${id}`, `Action ${predicate.changedSince} is not on every path`)
        if (node.kind === 'read') values.add(node.output)
        if (node.kind === 'call') for (const output of Object.values(node.outputs)) values.add(output)
        if (node.kind === 'finish' && node.outcome === 'success') for (const output of Object.keys(plan.outputs)) if (!values.has(output)) fail(`${base}.nodes.${id}`, `Output ${output} is not assigned on every successful path`)
        assigned.set(id, values)
        for (const next of new Set(successors(node))) { const left = remaining.get(next)! - 1; remaining.set(next, left); if (left === 0) order.push(next) }
      }
    }
  }
  for (const capability of needed) if (!recipe.requires.includes(capability)) fail('requires', `Missing capability ${capability}`)
  for (const [i, experience] of (recipe.experience ?? []).entries()) if (!Object.hasOwn(recipe.root.targets, experience.target)) fail(`experience.${i}.target`, 'Unknown root target')
  if (issues.length) return { ok: false, issues }
  // Count every branch and each occurrence of a child call, not just unique plans.
  const active = new Set<string>(); let expanded = 0; let actions = 0
  const visit = (name: string, depth: number): void => {
    if (active.has(name)) { fail(`subplans.${name}`, 'Recursive subplan call'); return }
    if (depth > 32) { fail(`subplans.${name}`, 'Subplan nesting exceeds limit'); return }
    active.add(name)
    for (const node of Object.values(plans[name]!.nodes)) {
      if (++expanded > recipe.limits.maxExpandedNodes) { fail('limits.maxExpandedNodes', 'Expanded node budget exceeded'); break }
      if (node.kind === 'click') actions++
      if (node.kind === 'independentGroup') actions += node.actions.length
      if (actions > recipe.limits.maxActions) { fail('limits.maxActions', 'Expanded action budget exceeded'); break }
      if (node.kind === 'call') visit(node.plan, depth + 1)
      if (issues.length) break
    }
    active.delete(name)
  }
  visit('root', 0)
  // Validate unreachable subplan call graphs too; they must not hide recursion.
  for (const name of Object.keys(recipe.subplans)) { if (issues.length) break; expanded = 0; actions = 0; visit(name, 0) }
  if (issues.length) return { ok: false, issues }
  // Unreferenced definitions are validated, but not charged to this run.
  expanded = 0; actions = 0; visit('root', 0)
  return issues.length ? { ok: false, issues } : { ok: true, recipe, cost: { nodes: expanded, actions } }
}
