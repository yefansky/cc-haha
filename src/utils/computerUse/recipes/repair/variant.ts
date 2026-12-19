import type { Recipe } from '../schema.js'
import { validateRecipe } from '../validate.js'
import type { RepairStep } from './engine.js'

export function repairSegment(original: Recipe, failedNode: string, throughNode = failedNode): string[] | undefined {
  const checked = validateRecipe(original)
  if (!checked.ok || checked.recipe.revision >= 1000000) return undefined
  const old = checked.recipe.root.nodes
  const segment: string[] = []; let cursor = failedNode
  while (segment.length < 32) {
    const node = old[cursor]
    if (!node || node.kind !== 'click' || segment.includes(cursor)) return undefined
    segment.push(cursor)
    if (cursor === throughNode) break
    cursor = node.next
  }
  if (segment.at(-1) !== throughNode) return undefined
  const originalNode = old[throughNode]
  if (!originalNode || originalNode.kind !== 'click' || 'changedSince' in originalNode.effect) return undefined
  const removed = new Set(segment)
  const hasUnsafeReference = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.some(hasUnsafeReference)
    if (!value || typeof value !== 'object') return false
    return Object.entries(value).some(([key, child]) => key === 'changedSince' && typeof child === 'string' && removed.has(child) || hasUnsafeReference(child))
  }
  if (hasUnsafeReference(checked.recipe)) return undefined
  for (const [id, node] of Object.entries(old)) {
    if (removed.has(id)) continue
    for (const field of ['next', 'whenTrue', 'whenFalse', 'whenUnknown', 'onReady', 'onTimeout', 'onUnknown'] as const) {
      const edge = (node as unknown as Record<string, unknown>)[field]
      if (typeof edge === 'string' && edge !== failedNode && removed.has(edge)) return undefined
    }
  }
  return segment
}

/** Replace an isolated linear root click segment while preserving its final observable exit. */
export function buildRepairVariant(original: Recipe, failedNode: string, steps: readonly RepairStep[], throughNode = failedNode): Recipe | undefined {
  const segment = repairSegment(original, failedNode, throughNode)
  if (!segment || !steps.length) return undefined
  const checked = validateRecipe(original)
  if (!checked.ok) return undefined
  const originalNode = checked.recipe.root.nodes[throughNode]
  if (!originalNode || originalNode.kind !== 'click') return undefined
  const variant = structuredClone(checked.recipe)
  variant.revision++
  const root = variant.root
  for (const id of segment.slice(1)) delete root.nodes[id]
  const unique = (prefix: string, existing: Record<string, unknown>) => {
    let i = 1, value = `${prefix}${i}`
    while (Object.hasOwn(existing, value)) value = `${prefix}${++i}`
    return value
  }
  const reserved: Record<string, unknown> = { ...root.nodes }
  const stepIds = [failedNode]
  for (let i = 1; i < steps.length; i++) { const id = unique('repair_node_', reserved); reserved[id] = true; stepIds.push(id) }
  let current = failedNode
  const exitCheck = unique('repair_exit_', reserved); reserved[exitCheck] = true
  const pause = unique('repair_pause_', reserved)
  for (const [index, step] of steps.entries()) {
    if (!step.effect || typeof step.effect !== 'object' || !step.effectTarget || !step.target || 'changedSince' in step.effect) return undefined
    const targetId = unique('repair_target_', root.targets)
    root.targets[targetId] = structuredClone(step.target)
    const effectId = unique('repair_effect_', root.targets)
    root.targets[effectId] = structuredClone(step.effectTarget)
    const next = index === steps.length - 1 ? exitCheck : stepIds[index + 1]!
    root.nodes[current] = { kind: 'click', target: targetId, effect: { ...structuredClone(step.effect), target: effectId }, next }
    current = next
  }
  root.nodes[exitCheck] = { kind: 'branch', condition: structuredClone(originalNode.effect), whenTrue: originalNode.next, whenFalse: pause, whenUnknown: pause }
  root.nodes[pause] = { kind: 'finish', outcome: 'pause', verify: [], reason: 'original_exit_unconfirmed' }
  const result = validateRecipe(variant)
  return result.ok ? result.recipe : undefined
}
