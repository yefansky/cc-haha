import { z } from 'zod'

const text = z.string().min(1).max(256)
const target = z.object({ role: text, name: text.optional(), automation_id: text.optional() }).strict().refine(value => !!value.name || !!value.automation_id, 'A name or automation ID is required')
const scope = z.object({ within: target, target }).strict()
const field = z.enum(['exists', 'name', 'value', 'selected', 'expanded', 'enabled'])
export const goal = scope.extend({ field, equals: z.union([z.string().max(256), z.number().finite(), z.boolean()]).optional(), output: text.optional(), fresh_after: scope.optional() }).strict().refine(value => (value.equals !== undefined) !== (value.output !== undefined), 'Choose exactly one literal or output comparison')
const output = scope.extend({ id: text, field }).strict()
const batchEffect = scope.extend({ field, equals: z.union([z.string().max(256), z.number().finite(), z.boolean()]) }).strict()
export const objectScope = scope.extend({ field, equals: z.union([z.string().min(1).max(256), z.number().finite(), z.boolean()]).optional(), key: text.optional(), contains: text.optional() }).strict().refine(value => (value.equals !== undefined && (typeof value.equals !== 'string' || value.equals.trim().length > 0) && value.contains === undefined && value.key === undefined) || (value.equals === undefined && value.contains !== undefined && value.contains.trim() === value.contains && value.contains.length > 0 && value.key !== undefined && value.key.trim() === value.key && value.key.length > 0 && !/[：:;；]/.test(value.key)), 'Choose equality or one uniquely keyed complete value')
const batchGroup = z.object({ targets: z.array(scope).min(2).max(16), effects: z.array(batchEffect).min(2).max(16), stable_layout: z.literal(true), allow_inflight: z.literal(true) }).strict()

/** Caller scope is separate from the external recipe. It never grants a tool permission. */
function isSafeData(value: unknown): boolean {
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }], seen = new Set<object>()
  let count = 0, bytes = 0
  try {
    while (stack.length) {
      const item = stack.pop()!
      if (++count > 20000 || item.depth > 32) return false
      if (typeof item.value === 'string') { bytes += Buffer.byteLength(item.value); if (bytes > 262144) return false; continue }
      if (item.value === null || typeof item.value === 'boolean') continue
      if (typeof item.value === 'number') { if (!Number.isFinite(item.value)) return false; continue }
      if (typeof item.value !== 'object') return false
      const obj = item.value as object, proto = Object.getPrototypeOf(obj)
      if (seen.has(obj) || (proto !== Object.prototype && proto !== Array.prototype && proto !== null) || Object.getOwnPropertySymbols(obj).length) return false
      seen.add(obj)
      for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(obj))) {
        if (Array.isArray(obj) && key === 'length') continue
        if (['__proto__', 'prototype', 'constructor'].includes(key) || !('value' in descriptor) || !descriptor.enumerable) return false
        if (Array.isArray(obj) && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= obj.length)) return false
        bytes += Buffer.byteLength(key); if (bytes > 262144) return false
        stack.push({ value: descriptor.value, depth: item.depth + 1 })
      }
      if (Array.isArray(obj) && Object.keys(obj).length !== obj.length) return false
    }
    return true
  } catch { return false }
}

const planObjectSchema = z.object({
  window_id: text,
  recipe: z.unknown().optional(),
  plan_handle: text.optional(),
  use_selected: z.literal(true).optional(),
  inputs: z.record(z.string(), z.union([z.string().max(256), z.number().finite(), z.boolean()])),
  allowed_targets: z.array(scope).max(64),
  allowed_outputs: z.array(output).max(64),
  batch_groups: z.array(batchGroup).max(16),
  goals: z.array(goal).min(1).max(16),
  object_scope: objectScope.optional(),
  repair_context: z.object({ app: text, intent: text, layout: text, version: text, strict_original: z.boolean().optional() }).strict().optional(),
}).strict().superRefine((value, ctx) => {
  if ([value.recipe !== undefined, value.plan_handle !== undefined, value.use_selected === true].filter(Boolean).length !== 1) ctx.addIssue({ code: 'custom', message: 'Choose exactly one plan source' })
  const dangerous = new Set(['__proto__', 'prototype', 'constructor'])
  for (const key of Object.keys(value.inputs)) if (dangerous.has(key)) ctx.addIssue({ code: 'custom', message: 'Unsafe input name' })
  const ids = value.allowed_outputs.map(item => item.id)
  if (ids.some(id => dangerous.has(id)) || new Set(ids).size !== ids.length) ctx.addIssue({ code: 'custom', message: 'Unsafe or repeated output name' })
  if (value.goals.some(item => item.output !== undefined && !ids.includes(item.output))) ctx.addIssue({ code: 'custom', message: 'Goal refers to an undeclared output' })
  if (value.goals.some(item => item.fresh_after && (!value.object_scope || item.field === 'exists' || item.field === 'name' || !value.allowed_targets.some(target => JSON.stringify(target) === JSON.stringify(item.fresh_after))))) ctx.addIssue({ code: 'custom', message: 'Freshness needs an independent object scope, observable changing field and allowed action' })
  if (value.repair_context && !value.object_scope) ctx.addIssue({ code: 'custom', message: 'Repair requires independently checked object scope' })
  for (const group of value.batch_groups) {
    const keys = group.targets.map(item => JSON.stringify(item))
    if (new Set(keys).size !== keys.length || group.effects.length !== keys.length || group.effects.some(effect => !keys.includes(JSON.stringify({ within: effect.within, target: effect.target }))) || new Set(group.effects.map(effect => JSON.stringify({ within: effect.within, target: effect.target }))).size !== keys.length) ctx.addIssue({ code: 'custom', message: 'Batch needs one effect per distinct target' })
  }
})
export const runPlanInputSchema = z.unknown().superRefine((value, ctx) => { if (!isSafeData(value)) ctx.addIssue({ code: 'custom', message: 'Unsafe or oversized request' }) }).pipe(planObjectSchema)
export type RunPlanInput = z.infer<typeof runPlanInputSchema>

/** Compact discovery; complete format/semantic checks happen locally at run time. */
export function buildRunPlanTool() {
  const selector = { type: 'object', properties: { role: { type: 'string' }, name: { type: 'string' }, automation_id: { type: 'string' } }, required: ['role'], anyOf: [{ required: ['name'] }, { required: ['automation_id'] }], additionalProperties: false }
  const scoped = { within: selector, target: selector }
  const fields = ['exists', 'name', 'value', 'selected', 'expanded', 'enabled']
  return {
    name: 'computer_run_plan',
    description: 'Run a bounded, externally authored control plan in the explicitly selected current window. Specify independently allowed targets and the required final visible condition. Each underlying action retains its own permissions. Static validity is not execution success.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        window_id: { type: 'string', minLength: 1, maxLength: 256 },
        recipe: { type: 'object', description: 'An inline v1 restricted plan.' },
        plan_handle: { type: 'string', description: 'Short-lived handle from computer_find_plans in this session.' },
        use_selected: { const: true, description: 'Use the version explicitly selected by the user through the library CLI.' },
        inputs: { type: 'object', additionalProperties: { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] } },
        allowed_targets: { type: 'array', maxItems: 64, items: { type: 'object', properties: scoped, required: ['within', 'target'], additionalProperties: false } },
        allowed_outputs: { type: 'array', maxItems: 64, items: { type: 'object', properties: { ...scoped, id: { type: 'string' }, field: { type: 'string', enum: fields } }, required: ['within', 'target', 'id', 'field'], additionalProperties: false } },
        batch_groups: { type: 'array', maxItems: 16, items: { type: 'object', properties: { targets: { type: 'array', minItems: 2, maxItems: 16, items: { type: 'object', properties: scoped, required: ['within', 'target'], additionalProperties: false } }, effects: { type: 'array', minItems: 2, maxItems: 16, items: { type: 'object', properties: { ...scoped, field: { type: 'string', enum: fields }, equals: { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] } }, required: ['within', 'target', 'field', 'equals'], additionalProperties: false } }, stable_layout: { const: true }, allow_inflight: { const: true } }, required: ['targets', 'effects', 'stable_layout', 'allow_inflight'], additionalProperties: false } },
        goals: { type: 'array', minItems: 1, maxItems: 16, items: { type: 'object', properties: { ...scoped, field: { type: 'string', enum: fields }, equals: { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] }, output: { type: 'string' }, fresh_after: { type: 'object', properties: scoped, required: ['within', 'target'], additionalProperties: false } }, required: ['within', 'target', 'field'], oneOf: [{ required: ['equals'] }, { required: ['output'] }], additionalProperties: false } },
        object_scope: { type: 'object', properties: { ...scoped, field: { type: 'string', enum: fields }, equals: { anyOf: [{ type: 'string', minLength: 1 }, { type: 'number' }, { type: 'boolean' }] }, key: { type: 'string', minLength: 1, maxLength: 256 }, contains: { type: 'string', minLength: 1, maxLength: 256, description: 'Exact complete value of the uniquely named key in a semicolon-separated key:value field.' } }, required: ['within', 'target', 'field'], oneOf: [{ required: ['equals'], not: { anyOf: [{ required: ['key'] }, { required: ['contains'] }] } }, { required: ['key', 'contains'], not: { required: ['equals'] } }], additionalProperties: false },
        repair_context: { type: 'object', properties: { app: { type: 'string' }, intent: { type: 'string' }, layout: { type: 'string' }, version: { type: 'string' }, strict_original: { type: 'boolean' } }, required: ['app', 'intent', 'layout', 'version'], additionalProperties: false },
      },
      required: ['window_id', 'inputs', 'allowed_targets', 'allowed_outputs', 'batch_groups', 'goals'], oneOf: [{ required: ['recipe'] }, { required: ['plan_handle'] }, { required: ['use_selected'] }], additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }
}

export const findPlansInputSchema = z.object({ app: text.optional(), intent: text.optional(), layout: text.optional(), plan_handle: text.optional(), experience_handle: text.optional(), cursor: text.optional(), subplan_id: text.optional(), node_id: text.optional(), offset: z.number().int().nonnegative().optional(), limit: z.number().int().min(1).max(50).optional(), max_bytes: z.number().int().min(1024).max(16384).optional() }).strict().refine(value => value.cursor ? !value.plan_handle && !value.experience_handle && !value.app && !value.intent && !value.layout && !value.subplan_id && !value.node_id && value.offset === undefined && value.limit === undefined && value.max_bytes === undefined : value.plan_handle ? !value.app && !value.intent : !value.experience_handle && !value.subplan_id && !value.node_id && value.offset === undefined && value.limit === undefined && value.max_bytes === undefined, 'Expansion requires a plan handle; search cursor is exclusive')
export function buildFindPlansTool() {
  return { name: 'computer_find_plans', description: 'Search the private plan library, or inspect a bounded, redacted portion of a plan using a current session handle. An optional experience handle provides an untrusted hint only; neither result grants action permission.', inputSchema: { type: 'object' as const, properties: { app: { type: 'string', maxLength: 256 }, intent: { type: 'string', maxLength: 256 }, layout: { type: 'string', maxLength: 256 }, plan_handle: { type: 'string', maxLength: 256 }, experience_handle: { type: 'string', maxLength: 256 }, cursor: { type: 'string', maxLength: 256 }, subplan_id: { type: 'string', maxLength: 256 }, node_id: { type: 'string', maxLength: 256 }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 50 }, max_bytes: { type: 'integer', minimum: 1024, maximum: 16384 } }, additionalProperties: false }, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } }
}
