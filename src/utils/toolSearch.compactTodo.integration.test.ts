import { afterAll, expect, mock, test } from 'bun:test'
import type { Tools } from '../Tool.js'

const oldFetch = globalThis.fetch
globalThis.fetch = (async () => { throw new Error('Network disabled in fixture') }) as typeof fetch
const analyze = { ...await import('./analyzeContext.js') }
const context = { ...await import('./context.js') }
const oldMode = process.env.ENABLE_TOOL_SEARCH
const oldCompact = process.env.CC_HAHA_EXPERIMENTAL_COMPACT_TODO
const oldBetas = process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
const countSchemas = mock(async (schemas: any[]) => schemas[0].description.includes('## Examples of When to Use the Todo List') ? 700 : 550)
mock.module('./analyzeContext.js', () => ({ ...analyze, countToolSchemasTokens: countSchemas }))
mock.module('./context.js', () => ({ ...context, getContextWindowForModel: () => 1000 }))
const { clearToolSchemaCache } = await import('./toolSchemaCache.js')
const { isToolSearchEnabled } = await import('./toolSearch.js')
const { TodoWriteTool } = await import('../tools/TodoWriteTool/TodoWriteTool.js')

afterAll(() => {
  globalThis.fetch = oldFetch
  if (oldMode === undefined) delete process.env.ENABLE_TOOL_SEARCH; else process.env.ENABLE_TOOL_SEARCH = oldMode
  if (oldCompact === undefined) delete process.env.CC_HAHA_EXPERIMENTAL_COMPACT_TODO; else process.env.CC_HAHA_EXPERIMENTAL_COMPACT_TODO = oldCompact
  if (oldBetas === undefined) delete process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS; else process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = oldBetas
  mock.module('./analyzeContext.js', () => analyze); mock.module('./context.js', () => context)
  clearToolSchemaCache()
})

test('auto-search recounts actual TodoWrite schema after the schema cache is cleared', async () => {
  process.env.ENABLE_TOOL_SEARCH = 'auto:10'
  delete process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
  delete process.env.CC_HAHA_EXPERIMENTAL_COMPACT_TODO
  clearToolSchemaCache()
  const tools = [{ name: 'ToolSearch' }, TodoWriteTool] as unknown as Tools
  const permissions = async () => ({} as any)
  expect(await isToolSearchEnabled('claude-sonnet-fixture', tools, permissions, [])).toBe(true)
  process.env.CC_HAHA_EXPERIMENTAL_COMPACT_TODO = '1'
  clearToolSchemaCache()
  // A smaller tool set can cross the auto threshold and disable deferral;
  // compact text alone therefore cannot guarantee a smaller first request.
  expect(await isToolSearchEnabled('claude-sonnet-fixture', tools, permissions, [])).toBe(false)
  expect(countSchemas).toHaveBeenCalledTimes(2)
})
