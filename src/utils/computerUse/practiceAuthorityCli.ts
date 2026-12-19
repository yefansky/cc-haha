import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { parsePlanJson } from './recipes/parse.js'
import { validateRecipe } from './recipes/validate.js'
import { practiceCandidate } from './practiceAuthority.js'

/** Read-only review candidate: never writes or enables a contract. */
export async function runPracticeCandidate(path: string) {
  const bytes = await readFile(path)
  if (bytes.length > 262144) throw new Error('Plan exceeds byte limit')
  const checked = validateRecipe(parsePlanJson(bytes))
  if (!checked.ok) throw new Error('Invalid plan')
  return { ...practiceCandidate(checked.recipe), planDigest: createHash('sha256').update(bytes).digest('hex'), requiresReview: ['app', 'intent', 'layout', 'version', 'context', 'objectScope', 'parentByTarget'] }
}
if (import.meta.main) {
  const path = process.argv[2]
  if (!path || process.argv.length !== 3) { process.stderr.write('Usage: bun practiceAuthorityCli.ts PLAN.json\n'); process.exitCode = 2 }
  else runPracticeCandidate(path).then(value => process.stdout.write(JSON.stringify(value, null, 2) + '\n'), () => { process.stderr.write('Unable to read or validate plan\n'); process.exitCode = 1 })
}
