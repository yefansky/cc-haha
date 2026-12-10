import { afterAll, beforeAll, expect, mock, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Tools } from '../Tool.js'

const contextModule = { ...await import('./context.js') }
mock.module('./context.js', () => ({ ...contextModule, getContextWindowForModel: () => 200000 }))
const originalFetch = globalThis.fetch
globalThis.fetch = (async () => { throw new Error('Network disabled in fixture') }) as unknown as typeof fetch
const previous = { config: process.env.CLAUDE_CONFIG_DIR, simple: process.env.CLAUDE_CODE_SIMPLE, search: process.env.ENABLE_TOOL_SEARCH, user: process.env.USER_TYPE, compact: process.env.DISABLE_AUTO_COMPACT }
let configDir: string
beforeAll(async () => {
  configDir = await mkdtemp(join(tmpdir(), 'context-tool-estimate-'))
  process.env.CLAUDE_CONFIG_DIR = configDir
  process.env.CLAUDE_CODE_SIMPLE = '1'
  process.env.DISABLE_AUTO_COMPACT = '1'
})
afterAll(async () => {
  globalThis.fetch = originalFetch
  mock.module('./context.js', () => contextModule)
  for (const [key, value] of Object.entries({ CLAUDE_CONFIG_DIR: previous.config, CLAUDE_CODE_SIMPLE: previous.simple, ENABLE_TOOL_SEARCH: previous.search, USER_TYPE: previous.user, DISABLE_AUTO_COMPACT: previous.compact })) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value
  }
  await rm(configDir, { recursive: true, force: true })
})
const permissions = async () => ({ mode: 'default' } as any)
const agents = { activeAgents: [], allAgents: [] }
const fixture = (name: string, extra = {}) => ({
  name, ...extra, inputJSONSchema: { type: 'object', properties: { path: { type: 'string' } } },
  prompt: async () => 'A small tool schema for the local estimation fixture.',
})

test('local estimate keeps MCP schema tokens without subtracting API overhead', async () => {
  process.env.ENABLE_TOOL_SEARCH = 'false'
  const { analyzeContextUsage, countToolDefinitionTokens } = await import('./analyzeContext.js')
  const tools = [fixture('mcp__fixture__read', { isMcp: true })] as unknown as Tools
  const expected = await countToolDefinitionTokens(tools, permissions, agents, 'claude-sonnet-fixture', true)
  expect(expected).toBeGreaterThan(0)
  expect(expected).toBeLessThan(500)
  const result = await analyzeContextUsage([], 'claude-sonnet-fixture', permissions, tools, agents, undefined, undefined, undefined, undefined, { estimateOnly: true })
  expect(result.categories.find(category => category.name === 'MCP tools')?.tokens).toBe(expected)
}, 20000)

test('local estimate keeps deferred built-in schema tokens without subtracting API overhead', async () => {
  process.env.ENABLE_TOOL_SEARCH = 'true'
  const { analyzeContextUsage, countToolDefinitionTokens } = await import('./analyzeContext.js')
  const tool = fixture('FixtureDeferred', { shouldDefer: true })
  const tools = [fixture('ToolSearch'), tool] as unknown as Tools
  const expected = await countToolDefinitionTokens([tool] as unknown as Tools, permissions, agents, 'claude-sonnet-fixture', true)
  expect(expected).toBeGreaterThan(0)
  expect(expected).toBeLessThan(500)
  const result = await analyzeContextUsage([], 'claude-sonnet-fixture', permissions, tools, agents, undefined, undefined, undefined, undefined, { estimateOnly: true })
  expect(result.categories.find(category => category.name === 'System tools (deferred)')?.tokens).toBe(expected)
}, 20000)


test('local per-tool details do not subtract an API preamble', async () => {
  process.env.USER_TYPE = 'ant'
  process.env.ENABLE_TOOL_SEARCH = 'false'
  const { analyzeContextUsage, countToolDefinitionTokens } = await import('./analyzeContext.js')
  const tools = [fixture('FixtureEager')] as unknown as Tools
  const expected = await countToolDefinitionTokens(tools, permissions, agents, 'claude-sonnet-fixture', true)
  expect(expected).toBeGreaterThan(0)
  expect(expected).toBeLessThan(500)
  const result = await analyzeContextUsage([], 'claude-sonnet-fixture', permissions, tools, agents, undefined, undefined, undefined, undefined, { estimateOnly: true })
  expect(result.systemTools?.find(tool => tool.name === 'FixtureEager')?.tokens).toBe(expected)
}, 20000)
