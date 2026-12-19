import { z } from 'zod'

// Version 1 is a data contract only. It does not authorize or execute input.
const id = z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/)
const label = z.string().min(1).max(256)
const scalar = z.union([z.string().max(256), z.number().finite(), z.boolean()])
const value = z.union([
  z.object({ literal: scalar }).strict(),
  z.object({ input: id }).strict(),
])
const input = z.discriminatedUnion('type', [
  z.object({ type: z.literal('string'), enum: z.array(z.string().max(256)).min(1).max(64).optional() }).strict(),
  z.object({ type: z.literal('number') }).strict(),
  z.object({ type: z.literal('integer'), enum: z.array(z.number().int()).min(1).max(64).optional() }).strict(),
  z.object({ type: z.literal('boolean') }).strict(),
])
const locatorName = z.union([label, z.object({ input: id }).strict()])
const locator = z.object({ role: label, name: locatorName.optional(), automationId: label.optional() }).strict()
  .refine(v => v.name !== undefined || v.automationId !== undefined, 'A locator needs a name or stable identifier')
const target = z.object({ within: locator, role: label, name: locatorName.optional(), automationId: label.optional() }).strict()
  .refine(v => v.name !== undefined || v.automationId !== undefined, 'A target needs a name or stable identifier')
const field = z.enum(['exists', 'enabled', 'selected', 'expanded', 'value', 'name'])
const predicate = z.union([
  z.object({ target: id, field, equals: value }).strict(),
  z.object({ target: id, field: z.enum(['value', 'name']), contains: value }).strict(),
  // Compare an observable field against the evidence captured before an action.
  z.object({ target: id, field: z.enum(['value', 'name']), changedSince: id }).strict(),
])
const click = z.object({ target: id, effect: predicate }).strict()
const edges = { next: id }
const nodes = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('observe'), ...edges }).strict(),
  z.object({ kind: z.literal('branch'), condition: predicate, whenTrue: id, whenFalse: id, whenUnknown: id }).strict(),
  z.object({ kind: z.literal('click'), ...click.shape, ...edges }).strict(),
  // A group expresses desired batching, not proof of independence. P1 must establish it.
  z.object({ kind: z.literal('independentGroup'), actions: z.array(click).min(2).max(16), verify: z.array(predicate).min(1).max(16), ...edges }).strict(),
  z.object({ kind: z.literal('wait'), all: z.array(predicate).min(1).max(16), timeoutMs: z.number().int().positive().max(100000),
    earliest: z.object({ from: z.enum(['plan_start', 'wait_start']), delayMs: z.number().int().nonnegative().max(100000) }).strict().optional(),
    onReady: id, onTimeout: id, onUnknown: id }).strict(),
  z.object({ kind: z.literal('read'), target: id, field, output: id, ...edges }).strict(),
  z.object({ kind: z.literal('call'), plan: id, args: z.record(id, value), outputs: z.record(id, id), ...edges }).strict(),
  z.object({ kind: z.literal('finish'), outcome: z.enum(['success', 'failure', 'pause']), verify: z.array(predicate).max(16), reason: label.optional() }).strict(),
])
const plan = z.object({
  inputs: z.record(id, input),
  outputs: z.record(id, z.enum(['string', 'number', 'boolean'])),
  targets: z.record(id, target),
  entry: id,
  nodes: z.record(id, nodes),
}).strict()
const appliesTo = z.object({ app: label, page: label, language: label.optional(), layout: label.optional() }).strict()
const source = z.object({ name: label, revision: label.optional() }).strict()

export const recipeSchema = z.object({
  formatVersion: z.literal(1),
  id,
  revision: z.number().int().positive().max(1000000),
  title: label,
  appliesTo,
  requires: z.array(z.enum(['controls.observe', 'controls.click', 'controls.read', 'condition.wait'])).max(16),
  limits: z.object({ maxExpandedNodes: z.number().int().positive().max(1024), maxActions: z.number().int().positive().max(256), totalMs: z.number().int().positive().max(300000) }).strict(),
  root: plan,
  subplans: z.record(id, plan),
  source: source.optional(),
  experience: z.array(z.object({ target: id, note: label }).strict()).max(64).optional(),
}).strict()

export type Recipe = z.infer<typeof recipeSchema>
export type RecipePlan = Recipe['root']
export type RecipeNode = RecipePlan['nodes'][string]
export const recipeJsonSchema = () => z.toJSONSchema(recipeSchema)

/** A single experience can be exchanged without inventing an executable plan. */
export const experienceSchema = z.object({
  formatVersion: z.literal(1),
  kind: z.literal('experience'),
  id,
  revision: z.number().int().positive().max(1000000),
  appliesTo: z.object({ app: label, treeId: id, treeRevision: z.number().int().positive().max(1000000), nodeId: id }).strict(),
  when: z.object({ toolbarLayout: z.enum(['collapsed', 'expanded']) }).strict(),
  preferExistingBranch: id,
  reason: label,
  evidence: z.object({ environment: label, result: z.literal('observed-at-source') }).strict().optional(),
  source: source.optional(),
}).strict()
export type StandaloneExperience = z.infer<typeof experienceSchema>
export const experienceJsonSchema = () => z.toJSONSchema(experienceSchema)
