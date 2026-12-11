import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { getContextWindowForModel } from '../../utils/context.js'
import { MODEL_CONTEXT_WINDOWS_ENV_KEY, MODEL_MAX_INPUT_TOKENS_ENV_KEY, getModelMaxInputTokensFromEnv } from '../../utils/model/modelContextWindows.js'
import { getAutoCompactThreshold, getEffectiveContextWindowSize } from './autoCompact.js'

const keys = [MODEL_CONTEXT_WINDOWS_ENV_KEY, MODEL_MAX_INPUT_TOKENS_ENV_KEY, 'CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', 'CLAUDE_CODE_DISABLE_1M_CONTEXT'] as const
let previous: Record<string, string | undefined>

beforeEach(() => {
  previous = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  for (const key of keys) delete process.env[key]
})

afterEach(() => {
  for (const key of keys) {
    if (previous[key] === undefined) delete process.env[key]
    else process.env[key] = previous[key]
  }
})

describe('independent maximum input limit', () => {
  test('keeps the displayed total window while the input ceiling controls compaction', () => {
    process.env[MODEL_CONTEXT_WINDOWS_ENV_KEY] = JSON.stringify({ 'example-model': 1_050_000 })
    process.env[MODEL_MAX_INPUT_TOKENS_ENV_KEY] = JSON.stringify({ 'example-model': 922_000 })
    expect(getContextWindowForModel('example-model')).toBe(1_050_000)
    expect(getEffectiveContextWindowSize('example-model')).toBe(922_000)
    expect(getAutoCompactThreshold('example-model')).toBe(909_000)
  })

  test('uses the total window limit when it is tighter, including a user-selected cap', () => {
    process.env[MODEL_CONTEXT_WINDOWS_ENV_KEY] = JSON.stringify({ 'example-model': 1_050_000 })
    process.env[MODEL_MAX_INPUT_TOKENS_ENV_KEY] = JSON.stringify({ 'example-model': 1_040_000 })
    expect(getAutoCompactThreshold('example-model')).toBe(1_017_000)
    process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = '500000'
    expect(getAutoCompactThreshold('example-model')).toBe(467_000)
  })

  test('preserves unknown models and honors a lower percentage threshold', () => {
    process.env[MODEL_MAX_INPUT_TOKENS_ENV_KEY] = JSON.stringify({ other: 922_000 })
    expect(getAutoCompactThreshold('unknown-model')).toBe(167_000)
    process.env[MODEL_CONTEXT_WINDOWS_ENV_KEY] = JSON.stringify({ 'example-model': 1_050_000 })
    process.env[MODEL_MAX_INPUT_TOKENS_ENV_KEY] = JSON.stringify({ 'example-model': 922_000 })
    process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = '50'
    expect(getAutoCompactThreshold('example-model')).toBe(461_000)
  })

  test('validates metadata and matches configured model aliases', () => {
    process.env[MODEL_MAX_INPUT_TOKENS_ENV_KEY] = JSON.stringify({ model: 8000, invalid: -1, fractional: 1.5 })
    expect(getModelMaxInputTokensFromEnv('provider/model[1m]')).toBe(8000)
    expect(getModelMaxInputTokensFromEnv('invalid')).toBeUndefined()
    expect(getModelMaxInputTokensFromEnv('fractional')).toBeUndefined()
    process.env[MODEL_MAX_INPUT_TOKENS_ENV_KEY] = '{'
    expect(getModelMaxInputTokensFromEnv('model')).toBeUndefined()
  })
})
