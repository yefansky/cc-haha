import { afterAll, expect, mock, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Tools } from '../Tool.js'
const oldFetch = globalThis.fetch
const originalEstimation = { ...await import('../services/tokenEstimation.js') }
const originalSearch = { ...await import('./toolSearch.js') }
const searchDecision = mock(originalSearch.isToolSearchEnabled)
mock.module('./toolSearch.js', () => ({ ...originalSearch, isToolSearchEnabled: searchDecision }))
const count = mock(async () => 700)
const fallback = mock(async () => 700)
mock.module('../services/tokenEstimation.js', () => ({ ...originalEstimation, countMessagesTokensWithAPI: count, countTokensViaHaikuFallback: fallback }))
globalThis.fetch = (async () => { throw new Error('Network disabled in fixture') }) as unknown as typeof fetch
const oldConfig = process.env.CLAUDE_CONFIG_DIR
const oldSimple = process.env.CLAUDE_CODE_SIMPLE
const oldSearch = process.env.ENABLE_TOOL_SEARCH
let configDir: string
afterAll(async () => {
  globalThis.fetch = oldFetch
  mock.module('../services/tokenEstimation.js', () => originalEstimation)
  mock.module('./toolSearch.js', () => originalSearch)
  for (const [key, value] of Object.entries({ CLAUDE_CONFIG_DIR: oldConfig, CLAUDE_CODE_SIMPLE: oldSimple, ENABLE_TOOL_SEARCH: oldSearch })) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value
  }
  if (configDir) await rm(configDir, { recursive: true, force: true })
})
test('API counts retain the existing preamble subtraction', async () => {
  configDir = await mkdtemp(join(tmpdir(), 'context-api-count-'))
  process.env.CLAUDE_CONFIG_DIR = configDir
  process.env.CLAUDE_CODE_SIMPLE = '1'
  process.env.ENABLE_TOOL_SEARCH = 'false'
  const { analyzeContextUsage } = await import('./analyzeContext.js')
  const tools = [{ name: 'mcp__fixture__read', isMcp: true, inputJSONSchema: { type: 'object', properties: {} }, prompt: async () => 'fixture' }] as unknown as Tools
  const result = await analyzeContextUsage([], 'claude-sonnet-fixture', async () => ({ mode: 'default' } as any), tools, { activeAgents: [], allAgents: [] })
  expect(count).toHaveBeenCalled()
  expect(result.categories.find(category => category.name === 'MCP tools')?.tokens).toBe(200)
}, 20000)


test('estimate-only context analysis in auto mode never starts API or model counts', async () => {
  process.env.ENABLE_TOOL_SEARCH = 'auto:10'
  count.mockClear()
  fallback.mockClear()
  searchDecision.mockClear()
  const { analyzeContextUsage } = await import('./analyzeContext.js')
  const tools = [
    { name: 'ToolSearch', inputJSONSchema: { type: 'object', properties: {} }, prompt: async () => 'search fixture' },
    { name: 'mcp__fixture__estimate_only', isMcp: true, inputJSONSchema: { type: 'object', properties: {} }, prompt: async () => 'fixture' },
  ] as unknown as Tools
  const result = await analyzeContextUsage([], 'claude-sonnet-fixture', async () => ({ mode: 'default' } as any), tools, { activeAgents: [], allAgents: [] }, undefined, undefined, undefined, undefined, { estimateOnly: true })
  expect(result.categories.find(category => category.name === 'MCP tools')?.tokens).toBeGreaterThan(0)
  expect(count).not.toHaveBeenCalled()
  expect(fallback).not.toHaveBeenCalled()
  expect(searchDecision).toHaveBeenCalledTimes(1)
}, 20000)
