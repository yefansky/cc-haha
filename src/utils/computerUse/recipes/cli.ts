import { open } from 'node:fs/promises'
import { recipeNodeCatalog } from './catalog.js'
import { parsePlanJson } from './parse.js'
import { experienceJsonSchema, recipeJsonSchema } from './schema.js'
import type { RecipePlan } from './schema.js'
import { validateExperience, validateRecipe } from './validate.js'
import { outlineRecipe, type OutlineOptions } from './outline.js'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { getCcHahaDir } from '../../envUtils.js'
import { createPracticeMemory } from './library/practice.js'
import { practiceScopeSchema } from './library/schema.js'
import { readPracticeAuthority } from '../practiceAuthority.js'

const maxBytes = 262144
function summarize(plan: RecipePlan) {
  return Object.entries(plan.nodes).map(([id, node]) => {
    if (node.kind === 'click') return { id, kind: node.kind, target: plan.targets[node.target], effect: node.effect, next: node.next }
    if (node.kind === 'independentGroup') return { id, kind: node.kind, targets: node.actions.map(action => plan.targets[action.target]), groupVerify: node.verify, batching: 'requires_runtime_independence_and_authorization', next: node.next }
    if (node.kind === 'branch') return { id, kind: node.kind, target: plan.targets[node.condition.target], condition: node.condition, whenTrue: node.whenTrue, whenFalse: node.whenFalse, whenUnknown: node.whenUnknown }
    if (node.kind === 'wait') return { id, kind: node.kind, conditions: node.all, timeoutMs: node.timeoutMs, earliest: node.earliest, onReady: node.onReady, onTimeout: node.onTimeout, onUnknown: node.onUnknown }
    if (node.kind === 'read') return { id, kind: node.kind, target: plan.targets[node.target], field: node.field, output: node.output, next: node.next }
    return { id, ...node }
  })
}
async function readInput(path: string): Promise<Uint8Array> {
  if (path === '-') {
    const chunks: Buffer[] = []; let total = 0
    for await (const chunk of process.stdin) {
      const part = Buffer.from(chunk); total += part.length
      if (total > maxBytes) throw new Error('Input exceeds byte limit')
      chunks.push(part)
    }
    return Buffer.concat(chunks)
  }
  const file = await open(path, 'r')
  try {
    const bytes = Buffer.alloc(maxBytes + 1); let used = 0
    while (used < bytes.length) {
      const { bytesRead } = await file.read(bytes, used, bytes.length - used, null)
      if (!bytesRead) break
      used += bytesRead
    }
    if (used > maxBytes) throw new Error('Input exceeds byte limit')
    return bytes.subarray(0, used)
  } finally { await file.close() }
}

export async function runReadOnlyCli(args: string[]): Promise<{ exitCode: number; body: unknown }> {
  const [command, ...rest] = args
  if (command === 'describe' && rest.length === 0) return { exitCode: 0, body: { status: 'format_only', nodes: recipeNodeCatalog, planSchema: recipeJsonSchema(), experienceSchema: experienceJsonSchema() } }
  if (command === 'outline') {
    try {
      if (rest.length < 2 || rest.length % 2 !== 0 || rest[0] !== '--input' || !rest[1]) throw new Error('Usage: outline --input FILE|- [--subplan ID] [--node ID] [--offset N] [--history-scope JSON]')
      const options: OutlineOptions = {}; const seen = new Set<string>(); let historyScope: string | undefined
      for (let i = 2; i < rest.length; i += 2) {
        const flag = rest[i]!, value = rest[i + 1]!
        if (seen.has(flag) || !value) throw new Error('Invalid outline options')
        seen.add(flag)
        if (flag === '--plan') options.planId = value
        else if (flag === '--subplan') options.subplanId = value
        else if (flag === '--node') options.nodeId = value
        else if (flag === '--history-scope') historyScope = value
        else if (flag === '--offset' && /^(0|[1-9]\d*)$/.test(value)) options.offset = Number(value)
        else throw new Error('Invalid outline options')
      }
      const bytes = await readInput(rest[1])
      if (historyScope) {
        const scope = practiceScopeSchema.parse(parsePlanJson(Buffer.from(historyScope)))
        if (createHash('sha256').update(bytes).digest('hex') !== scope.planDigest) throw new Error('History does not match plan bytes')
        const memory = createPracticeMemory({ root: path.join(getCcHahaDir(), 'computer-use', 'practice-memory') })
        const found = await memory.query(scope, 0, 50)
        if (!found.enabled) throw new Error('Practice memory disabled')
        const authority = await readPracticeAuthority(path.join(getCcHahaDir(), 'computer-use'), new AbortController().signal)
        const contracts = authority?.authority.contracts.filter(item => item.enabled && item.app === scope.app && item.intent === scope.intent && item.layout === scope.layout && item.version === scope.version && item.planDigest === scope.planDigest && item.recordFailures) ?? []
        options.history = { scope, lessons: found.entries, failures: contracts.length === 1 ? found.failures : [], truncated: found.truncated }
      }
      const result = outlineRecipe(parsePlanJson(bytes), options)
      return { exitCode: result.ok ? 0 : 1, body: result }
    } catch { return { exitCode: 1, body: { ok: false, error: 'invalid_outline_request' } } }
  }
  if ((command !== 'validate' && command !== 'explain') || rest.length !== 2 || rest[0] !== '--input' || !rest[1]) return { exitCode: 2, body: { ok: false, error: 'Usage: describe | validate --input FILE|- | explain --input FILE|-' } }
  try {
    const input = parsePlanJson(await readInput(rest[1]))
    if (input && typeof input === 'object' && !Array.isArray(input) && 'kind' in input && input.kind === 'experience') {
      const result = validateExperience(input)
      return { exitCode: result.ok ? 0 : 1, body: result.ok ? { ok: true, kind: 'experience', experience: result.experience, execution: 'not_supported' } : result }
    }
    const result = validateRecipe(input)
    if (!result.ok) return { exitCode: 1, body: result }
    return { exitCode: 0, body: command === 'validate' ? { ok: true, id: result.recipe.id, revision: result.recipe.revision, cost: result.cost, execution: 'not_started' }
      : { ok: true, id: result.recipe.id, revision: result.recipe.revision, appliesTo: result.recipe.appliesTo, requires: result.recipe.requires,
          inputs: result.recipe.root.inputs, outputs: result.recipe.root.outputs, entry: result.recipe.root.entry,
          summary: summarize(result.recipe.root), targets: result.recipe.root.targets,
          subplans: Object.fromEntries(Object.entries(result.recipe.subplans).map(([id, plan]) => [id, summarize(plan)])),
          cost: result.cost, execution: 'not_started' } }
  } catch (error) { return { exitCode: 1, body: { ok: false, error: error instanceof Error ? error.message : 'Invalid input' } } }
}

if ((import.meta as ImportMeta & { main?: boolean }).main) {
  const result = await runReadOnlyCli(process.argv.slice(2))
  process.stdout.write(`${JSON.stringify(result.body)}\n`)
  process.exitCode = result.exitCode
}
