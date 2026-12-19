import { createHash } from 'node:crypto'
import { z } from 'zod'
import { parsePlanJson } from './recipes/parse.js'
import { readSourceFile } from './recipes/library/io.js'
import type { Recipe } from './recipes/schema.js'
import { objectScope } from './planTool.js'

const id = z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/)
const locator = z.object({ role: z.string().min(1).max(64), automationId: z.string().min(1).max(256) }).strict()
const target = locator.extend({ within: locator }).strict()
const contract = z.object({ enabled: z.boolean(), recordFailures: z.boolean().default(false), app: id, intent: id, layout: id, version: id, planDigest: z.string().regex(/^[a-f0-9]{64}$/), planId: id,
  context: z.object({ app: target, layout: target, version: target }).strict(), objectScope,
  nodeIds: z.array(id).min(1).max(1024), parentByTarget: z.record(id, id),
}).strict().refine(value => new Set(value.nodeIds).size === value.nodeIds.length && Object.keys(value.parentByTarget).length <= 256)
const schema = z.object({ formatVersion: z.literal(1), contracts: z.array(contract).max(64) }).strict().refine(value => new Set(value.contracts.map(item => JSON.stringify([item.app,item.intent,item.layout,item.version,item.planDigest]))).size === value.contracts.length)
export type PracticeContract = z.infer<typeof contract>
export function validatePracticeAuthority(value: unknown) { return schema.safeParse(value) }
export async function readPracticeAuthority(root: string, signal: AbortSignal) {
  if (signal.aborted) return undefined
  try { const bytes = await readSourceFile(root, 'practice-contracts.json'); if (signal.aborted) return undefined; return { authority: schema.parse(parsePlanJson(bytes)), digest: createHash('sha256').update(bytes).digest('hex') } } catch { return undefined }
}
/** Review aid only. No configuration is written or enabled by this function. */
export function practiceCandidate(recipe: Recipe) {
  return { enabled: false as const, planId: recipe.id, nodeIds: Object.keys(recipe.root.nodes), targetsNeedingReviewedParents: Object.keys(recipe.root.targets) }
}
