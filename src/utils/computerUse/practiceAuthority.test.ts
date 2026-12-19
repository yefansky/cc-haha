import { expect, test } from 'bun:test'
import { validatePracticeAuthority } from './practiceAuthority.js'
import { runPracticeCandidate } from './practiceAuthorityCli.js'
import { join } from 'node:path'

test('candidate is read-only and disabled; malformed policy cannot authorize', async () => {
  const candidate = await runPracticeCandidate(join(import.meta.dir, 'recipes/examples/bench-preview-a.v1.json'))
  expect(candidate.enabled).toBe(false)
  expect(candidate.planDigest).toMatch(/^[a-f0-9]{64}$/)
  expect(candidate.nodeIds.length).toBeGreaterThan(1)
  expect(validatePracticeAuthority({ formatVersion: 1, contracts: [{ enabled: true }] }).success).toBe(false)
})
