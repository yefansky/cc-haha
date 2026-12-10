import { afterAll, expect, mock, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Tools } from '../Tool.js'
const oldFetch = globalThis.fetch
const originalEstimation = { ...await import('../services/tokenEstimation.js') }
const count = mock(async () => 700)
mock.module('../services/tokenEstimation.js', () => ({ ...originalEstimation, countMessagesTokensWithAPI: count }))
globalThis.fetch = (async () => { throw new Error('Network disabled in fixture') }) as unknown as typeof fetch
const oldConfig = process.env.CLAUDE_CONFIG_DIR
const oldSimple = process.env.CLAUDE_CODE_SIMPLE
const oldSearch = process.env.ENABLE_TOOL_SEARCH
let configDir: string
afterAll(async () => {
  globalThis.fetch = oldFetch
  mock.module('../services/tokenEstimation.js', () => originalEstimation)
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
