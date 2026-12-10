import { afterAll, beforeEach, expect, spyOn, test } from 'bun:test'
import type { Tools } from '../Tool.js'

const oldFetch = globalThis.fetch
globalThis.fetch = (async () => { throw new Error('Network disabled in fixture') }) as unknown as typeof fetch
const tokenEstimation = await import('../services/tokenEstimation.js')
const context = await import('./context.js')
const oldMode = process.env.ENABLE_TOOL_SEARCH
const oldBetas = process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
const calls: Array<string | undefined> = []
const count = spyOn(tokenEstimation, 'countMessagesTokensWithAPI').mockImplementation(async (_messages, _tools, model?: string) => {
  calls.push(model)
  return model === 'claude-sonnet-fixture' ? 700 : 550
})
const fallback = spyOn(tokenEstimation, 'countTokensViaHaikuFallback').mockResolvedValue(null)
const windowSize = spyOn(context, 'getContextWindowForModel').mockReturnValue(1000)
const { isToolSearchEnabled } = await import('./toolSearch.js')

beforeEach(() => { calls.length = 0; count.mockClear(); fallback.mockClear() })
afterAll(() => {
  count.mockRestore(); fallback.mockRestore(); windowSize.mockRestore(); globalThis.fetch = oldFetch
  if (oldMode === undefined) delete process.env.ENABLE_TOOL_SEARCH; else process.env.ENABLE_TOOL_SEARCH = oldMode
  if (oldBetas === undefined) delete process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS; else process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = oldBetas
})

test('automatic tool search keeps the existing fallback if requested-model counting is unavailable', async () => {
  process.env.ENABLE_TOOL_SEARCH = 'auto:10'
  delete process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
  const tools = [
    { name: 'ToolSearch' },
    { name: 'mcp__counting_model_fixture__fallback', isMcp: true, inputJSONSchema: { type: 'object', properties: {} }, prompt: async () => 'fixture description' },
  ] as unknown as Tools
  count.mockImplementationOnce(async (_messages, _tools, model) => { calls.push(model); return null })
  fallback.mockResolvedValueOnce(700)
  const permissions = async () => ({} as any)
  expect(await isToolSearchEnabled('claude-sonnet-fixture', tools, permissions, [])).toBe(true)
  expect(calls).toEqual(['claude-sonnet-fixture'])
  expect(fallback).toHaveBeenCalledTimes(1)
})

test('automatic tool search counts the actual requested model through the real counting wrapper', async () => {
  process.env.ENABLE_TOOL_SEARCH = 'auto:10'
  delete process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
  const tools = [
    { name: 'ToolSearch' },
    { name: 'mcp__counting_model_fixture__lookup', isMcp: true, inputJSONSchema: { type: 'object', properties: {} }, prompt: async () => 'fixture description' },
  ] as unknown as Tools
  const permissions = async () => ({} as any)
  expect(await isToolSearchEnabled('claude-sonnet-fixture', tools, permissions, [])).toBe(true)
  expect(await isToolSearchEnabled('claude-opus-fixture', tools, permissions, [])).toBe(false)
  expect(calls).toEqual(['claude-sonnet-fixture', 'claude-opus-fixture'])
  expect(fallback).not.toHaveBeenCalled()
})
