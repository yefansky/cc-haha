import { createHash } from 'node:crypto'
import { z } from 'zod'
import { parsePlanJson } from './recipes/parse.js'
import { readSourceFile } from './recipes/library/io.js'
import { goal, objectScope } from './planTool.js'
const id = z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/)
const locator = z.object({ role: z.string().min(1).max(64), automationId: z.string().min(1).max(256) }).strict()
const target = locator.extend({ within: locator }).strict()
const contract = z.object({ id, enabled: z.boolean(), app: id, intent: id, layout: id, version: id, planDigest: z.string().regex(/^[a-f0-9]{64}$/),
  objectScope, goals: z.array(goal).min(1).max(16), context: z.object({ app: target, layout: target, version: target }).strict(),
  oldArea: target, newPage: target, newExit: target, navigation: target, navigationEffect: target,
  entry: id, region: z.array(id).min(1).max(64), oldExitNode: id, continuation: id, invalidatedTargets: z.array(id).max(256),
}).strict().refine(item => new Set(item.region).size === item.region.length && new Set(item.invalidatedTargets).size === item.invalidatedTargets.length)
const schema = z.object({ formatVersion: z.literal(1), contracts: z.array(contract).max(64) }).strict().refine(value => new Set(value.contracts.map(item => item.id)).size === value.contracts.length)
export type EquivalentAuthority = z.infer<typeof schema>
export async function readEquivalentAuthority(root: string, signal: AbortSignal) {
  if (signal.aborted) return undefined
  try { const bytes = await readSourceFile(root, 'equivalent-contracts.json'); if (signal.aborted) return undefined; return { authority: schema.parse(parsePlanJson(bytes)), digest: createHash('sha256').update(bytes).digest('hex') } } catch { return undefined }
}
