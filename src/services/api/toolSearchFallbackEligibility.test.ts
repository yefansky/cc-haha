import { expect, test } from 'bun:test'
import { isToolSearchFallbackEligible } from './toolSearchFallbackEligibility.js'

// This gate only establishes local preconditions; it does not establish that
// a remote rejection is genuine or that the provider performed no action.
const safe = {
  experimentalEnabled: true,
  useToolSearch: true,
  firstAttempt: true,
  signalAborted: false,
  creationRetryBudgetRemaining: 1,
  streamRetryBudgetRemaining: 1,
  compactBudgetRemaining: 1,
  cachedMCEnabled: false,
  cacheEditingHeaderLatched: false,
  searchBetaExclusivelyAdded: true,
  hasExtraBody: false,
  hasExtraToolSchemas: false,
  hasAdvisor: false,
  transport: 'direct-anthropic' as const,
  trustedNoRemoteExecutionOnReject: true,
}

test('accepts only the explicit, bounded, locally safe request snapshot', () => {
  expect(isToolSearchFallbackEligible(safe)).toBe(true)
})

test.each([
  ['default off', { experimentalEnabled: false }],
  ['search disabled', { useToolSearch: false }],
  ['not first attempt', { firstAttempt: false }],
  ['cancelled', { signalAborted: true }],
  ['creation retries disabled', { creationRetryBudgetRemaining: 0 }],
  ['stream retries disabled', { streamRetryBudgetRemaining: 0 }],
  ['compact budget exhausted', { compactBudgetRemaining: 0 }],
  ['cached microcompact enabled', { cachedMCEnabled: true }],
  ['cache editing beta latched', { cacheEditingHeaderLatched: true }],
  ['shared search beta', { searchBetaExclusivelyAdded: false }],
  ['extra request body', { hasExtraBody: true }],
  ['extra tool schema', { hasExtraToolSchemas: true }],
  ['advisor tool', { hasAdvisor: true }],
  ['bedrock translation', { transport: 'bedrock' }],
  ['azure translation', { transport: 'azure-openai' }],
  ['oauth translation', { transport: 'openai-oauth' }],
  ['untrusted route execution boundary', { trustedNoRemoteExecutionOnReject: false }],
] as const)('rejects %s', (_name, override) => {
  expect(isToolSearchFallbackEligible({ ...safe, ...override })).toBe(false)
})

test.each([
  ['missing experiment opt-in', { experimentalEnabled: undefined }],
  ['unknown search beta ownership', { searchBetaExclusivelyAdded: undefined }],
  ['unknown cache state', { cachedMCEnabled: undefined }],
  ['unknown remote execution boundary', { trustedNoRemoteExecutionOnReject: undefined }],
  ['unknown transport', { transport: undefined }],
  ['invalid creation budget', { creationRetryBudgetRemaining: NaN }],
  ['infinite stream budget', { streamRetryBudgetRemaining: Infinity }],
  ['negative compact budget', { compactBudgetRemaining: -1 }],
] as const)('fails closed for %s', (_name, override) => {
  expect(isToolSearchFallbackEligible({ ...safe, ...override } as never)).toBe(false)
})

test('absent optional compact budget permits an otherwise safe request', () => {
  expect(isToolSearchFallbackEligible({ ...safe, compactBudgetRemaining: undefined })).toBe(true)
})

test('does not mutate input or share eligibility between concurrent requests', async () => {
  const guarded = Object.freeze({ ...safe, signalAborted: true })
  const allowed = Object.freeze({ ...safe })
  const results = await Promise.all([guarded, allowed, guarded, allowed].map(async input => isToolSearchFallbackEligible(input)))
  expect(results).toEqual([false, true, false, true])
  expect(guarded.signalAborted).toBe(true)
  expect(allowed.signalAborted).toBe(false)
})
