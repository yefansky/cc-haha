import { afterAll, expect, mock, test } from 'bun:test'
import type { Tools } from '../Tool.js'

const oldFetch = globalThis.fetch
globalThis.fetch = (async () => { throw new Error('Network disabled in fixture') }) as unknown as typeof fetch
const analyze = { ...await import('./analyzeContext.js') }
const context = { ...await import('./context.js') }
const oldMode = process.env.ENABLE_TOOL_SEARCH
const oldCompact = process.env.CC_HAHA_EXPERIMENTAL_COMPACT_TODO
const oldBetas = process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
let contextWindow = 1000
const countSchemas = mock(async (schemas: any[]): Promise<number | null> => schemas[0].description.includes('## Examples of When to Use the Todo List') ? 700 : 550)
mock.module('./analyzeContext.js', () => ({ ...analyze, countToolSchemasTokens: countSchemas }))
mock.module('./context.js', () => ({ ...context, getContextWindowForModel: () => contextWindow }))
const { clearToolSchemaCache } = await import('./toolSchemaCache.js')
const { isToolSearchEnabled } = await import('./toolSearch.js')
const { TodoWriteTool } = await import('../tools/TodoWriteTool/TodoWriteTool.js')
const { PROMPT } = await import('../tools/TodoWriteTool/prompt.js')
const { compactTodoPrompt } = await import('../tools/TodoWriteTool/compactPrompt.js')
const { toolToAPISchema } = await import('./api.js')

afterAll(() => {
  globalThis.fetch = oldFetch
  if (oldMode === undefined) delete process.env.ENABLE_TOOL_SEARCH; else process.env.ENABLE_TOOL_SEARCH = oldMode
  if (oldCompact === undefined) delete process.env.CC_HAHA_EXPERIMENTAL_COMPACT_TODO; else process.env.CC_HAHA_EXPERIMENTAL_COMPACT_TODO = oldCompact
  if (oldBetas === undefined) delete process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS; else process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = oldBetas
  mock.module('./analyzeContext.js', () => analyze); mock.module('./context.js', () => context)
  clearToolSchemaCache()
})

test('compact TodoWrite does not disable auto deferral at the original threshold', async () => {
  process.env.ENABLE_TOOL_SEARCH = 'auto:10'
  delete process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
  delete process.env.CC_HAHA_EXPERIMENTAL_COMPACT_TODO
  clearToolSchemaCache()
  const tools = [{ name: 'ToolSearch' }, TodoWriteTool] as unknown as Tools
  const permissions = async () => ({} as any)
  expect(await isToolSearchEnabled('claude-sonnet-fixture', tools, permissions, [])).toBe(true)
  process.env.CC_HAHA_EXPERIMENTAL_COMPACT_TODO = '1'
  clearToolSchemaCache()
  const actualSchema = await toolToAPISchema(TodoWriteTool, { getToolPermissionContext: permissions, tools, agents: [], model: 'claude-sonnet-fixture' }) as any
  expect(actualSchema.description).toBe(compactTodoPrompt(PROMPT))
  expect(await isToolSearchEnabled('claude-sonnet-fixture', tools, permissions, [])).toBe(true)
  expect(countSchemas).toHaveBeenCalledTimes(1)
})


test('character fallback preserves deferral when compact Todo crosses the threshold', async () => {
  process.env.ENABLE_TOOL_SEARCH = 'auto:10'
  delete process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
  delete process.env.CC_HAHA_EXPERIMENTAL_COMPACT_TODO
  contextWindow = 20000
  clearToolSchemaCache()
  const tools = [{ name: 'ToolSearch' }, TodoWriteTool] as unknown as Tools
  const permissions = async () => ({} as any)
  countSchemas.mockImplementationOnce(async () => null).mockImplementationOnce(async () => null)
  expect(await isToolSearchEnabled('claude-fallback-fixture', tools, permissions, [])).toBe(true)
  process.env.CC_HAHA_EXPERIMENTAL_COMPACT_TODO = '1'
  clearToolSchemaCache()
  expect(await isToolSearchEnabled('claude-fallback-fixture', tools, permissions, [])).toBe(true)
  contextWindow = 1000
})


test('threshold counting copies the compact schema without changing the cached model schema', async () => {
  process.env.ENABLE_TOOL_SEARCH = 'auto:10'
  delete process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
  process.env.CC_HAHA_EXPERIMENTAL_COMPACT_TODO = '1'
  clearToolSchemaCache()
  countSchemas.mockClear()
  const tools = [{ name: 'ToolSearch' }, TodoWriteTool] as unknown as Tools
  const permissions = async () => ({} as any)
  const options = { getToolPermissionContext: permissions, tools, agents: [], model: 'claude-copy-fixture' }
  const schema = await toolToAPISchema(TodoWriteTool, options) as any
  expect(schema.description).toBe(compactTodoPrompt(PROMPT))
  expect(await isToolSearchEnabled(options.model, tools, permissions, [])).toBe(true)
  expect(countSchemas.mock.calls[0]![0][0].description).toBe(PROMPT)
  expect(schema.description).toBe(compactTodoPrompt(PROMPT))
  expect((await toolToAPISchema(TodoWriteTool, options) as any).description).toBe(compactTodoPrompt(PROMPT))
})
