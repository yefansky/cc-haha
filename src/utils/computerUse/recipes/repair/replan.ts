import type { Recipe, RecipeNode } from '../schema.js'
import { validateRecipe } from '../validate.js'
import type { Locator } from './discover.js'
import type { RepairStep } from './engine.js'

/** Constructed and independently verified by the trusted host, never by a plan/model. */
export type EquivalentExitContract = {
  contractId: string
  objectScopeContractId: string
  goalContractId: string
  forbiddenEffectsContractId: string
  entry: string
  region: readonly string[]
  continuation: string
  oldExitNode: string
  oldExitEffect: Extract<RecipeNode, { kind: 'click' }>['effect']
  invalidatedTargets: readonly string[]
  replacementTarget: Locator
  replacementCondition: Extract<RecipeNode, { kind: 'branch' }>['condition']
}
const edges = (node: RecipeNode): string[] => node.kind === 'branch' ? [node.whenTrue, node.whenFalse, node.whenUnknown] : node.kind === 'wait' ? [node.onReady, node.onTimeout, node.onUnknown] : node.kind === 'finish' ? [] : [node.next]

/** Pure candidate generation; independent business equivalence must be checked by the host. */
export function buildEquivalentReplan(original: Recipe, steps: readonly RepairStep[], contract: EquivalentExitContract, hostVerified: boolean): Recipe | undefined {
  const checked = validateRecipe(original)
  const logicalId = (value: string) => /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(value)
  if (!contract || !Array.isArray(contract.region) || !Array.isArray(contract.invalidatedTargets) || !contract.replacementCondition || typeof contract.replacementCondition !== 'object' || !contract.replacementTarget) return undefined
  if (!hostVerified || !checked.ok || !steps.length || checked.recipe.revision >= 1000000 || ![contract.contractId, contract.objectScopeContractId, contract.goalContractId, contract.forbiddenEffectsContractId].every(logicalId) || !contract.region.length || contract.region.length > 64 || new Set(contract.region).size !== contract.region.length || !contract.region.includes(contract.entry) || !contract.region.includes(contract.oldExitNode) || contract.region.includes(contract.continuation) || !('equals' in contract.replacementCondition) || !('literal' in contract.replacementCondition.equals) || contract.replacementCondition.equals.literal !== true || !['exists', 'expanded'].includes(contract.replacementCondition.field)) return undefined
  const root = checked.recipe.root, region = new Set(contract.region)
  const oldExit = root.nodes[contract.oldExitNode]
  if (!oldExit || oldExit.kind !== 'click' || JSON.stringify(oldExit.effect) !== JSON.stringify(contract.oldExitEffect)) return undefined
  if (!Object.hasOwn(root.nodes, contract.continuation) || (region.has(root.entry) && root.entry !== contract.entry)) return undefined
  for (const id of region) {
    const node = root.nodes[id]
    if (!node || node.kind === 'finish' || node.kind === 'read' || node.kind === 'call' || edges(node).some(next => !region.has(next) && next !== contract.continuation)) return undefined
    if (edges(node).includes(contract.continuation) && id !== contract.oldExitNode) return undefined
  }
  if (oldExit.next !== contract.continuation) return undefined
  for (const [id, node] of Object.entries(root.nodes)) if (!region.has(id) && edges(node).some(next => region.has(next) && next !== contract.entry)) return undefined
  const reached = new Set<string>(), pending = [contract.entry]
  while (pending.length) { const id = pending.pop()!; if (reached.has(id) || !region.has(id)) continue; reached.add(id); pending.push(...edges(root.nodes[id]!)) }
  if (reached.size !== region.size) return undefined
  const referencesRemovedAction = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.some(referencesRemovedAction)
    if (!value || typeof value !== 'object') return false
    return Object.entries(value).some(([key, child]) => key === 'changedSince' && typeof child === 'string' && region.has(child) || referencesRemovedAction(child))
  }
  if (referencesRemovedAction(checked.recipe)) return undefined
  const invalidated = new Set(contract.invalidatedTargets), seen = new Set<string>(), suffix = [contract.continuation]
  const referencesInvalidTarget = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.some(referencesInvalidTarget)
    if (!value || typeof value !== 'object') return false
    return Object.entries(value).some(([key, child]) => key === 'target' && typeof child === 'string' && invalidated.has(child) || referencesInvalidTarget(child))
  }
  while (suffix.length) {
    const id = suffix.pop()!
    if (seen.has(id)) continue
    const node = root.nodes[id]
    if (!node || region.has(id) || referencesInvalidTarget(node)) return undefined
    seen.add(id); suffix.push(...edges(node))
  }
  const variant = structuredClone(checked.recipe); variant.revision++
  for (const id of region) if (id !== contract.entry) delete variant.root.nodes[id]
  const unique = (prefix: string, entries: Record<string, unknown>) => { let i = 1, id = `${prefix}${i}`; while (Object.hasOwn(entries, id)) id = `${prefix}${++i}`; return id }
  const reserved: Record<string, unknown> = { ...variant.root.nodes }, ids = [contract.entry]
  for (let i = 1; i < steps.length; i++) { const id = unique('replan_node_', reserved); reserved[id] = true; ids.push(id) }
  const exit = unique('replan_exit_', reserved); reserved[exit] = true
  const pause = unique('replan_pause_', reserved)
  for (const [index, step] of steps.entries()) {
    if (!step.effect || 'changedSince' in step.effect) return undefined
    const target = unique('replan_target_', variant.root.targets); variant.root.targets[target] = structuredClone(step.target)
    const effectTarget = unique('replan_effect_', variant.root.targets); variant.root.targets[effectTarget] = structuredClone(step.effectTarget)
    variant.root.nodes[ids[index]!] = { kind: 'click', target, effect: { ...structuredClone(step.effect), target: effectTarget }, next: ids[index + 1] ?? exit }
  }
  const replacement = unique('replan_exit_target_', variant.root.targets); variant.root.targets[replacement] = structuredClone(contract.replacementTarget)
  variant.root.nodes[exit] = { kind: 'branch', condition: { ...structuredClone(contract.replacementCondition), target: replacement }, whenTrue: contract.continuation, whenFalse: pause, whenUnknown: pause }
  variant.root.nodes[pause] = { kind: 'finish', outcome: 'pause', verify: [], reason: 'equivalent_exit_unconfirmed' }
  const result = validateRecipe(variant)
  return result.ok ? result.recipe : undefined
}
