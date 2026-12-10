import { afterAll, expect, mock, test } from 'bun:test'
import type { Tools } from '../Tool.js'
const analyze = { ...await import('./analyzeContext.js') }
const context = { ...await import('./context.js') }
const api = { ...await import('./api.js') }
const { PROMPT } = await import('../tools/TodoWriteTool/prompt.js')
const { compactTodoPrompt } = await import('../tools/TodoWriteTool/compactPrompt.js')
const oldMode = process.env.ENABLE_TOOL_SEARCH
const oldCompact = process.env.CC_HAHA_EXPERIMENTAL_COMPACT_TODO
const oldBetas = process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
const countSchemas = mock(async (_schemas: any[]) => 1000)
mock.module('./analyzeContext.js', () => ({ ...analyze, countToolSchemasTokens: countSchemas }))
mock.module('./context.js', () => ({ ...context, getContextWindowForModel: () => 1000 }))
mock.module('./api.js', () => ({ ...api, toolToAPISchema: async (tool: any) => tool.schema }))
const { isToolSearchEnabled } = await import('./toolSearch.js')
const permissions = async () => ({} as any)
const compact = compactTodoPrompt(PROMPT)
afterAll(() => {
  if (oldMode === undefined) delete process.env.ENABLE_TOOL_SEARCH; else process.env.ENABLE_TOOL_SEARCH = oldMode
  if (oldCompact === undefined) delete process.env.CC_HAHA_EXPERIMENTAL_COMPACT_TODO; else process.env.CC_HAHA_EXPERIMENTAL_COMPACT_TODO = oldCompact
  if (oldBetas === undefined) delete process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS; else process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = oldBetas
  mock.module('./analyzeContext.js', () => analyze); mock.module('./context.js', () => context); mock.module('./api.js', () => api)
})
test.each(['mcp', 'duplicate', 'unreviewed', 'disabled'])('threshold preserves schemas for %s', async kind => {
  process.env.ENABLE_TOOL_SEARCH = 'auto:10'
  delete process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
  if (kind === 'disabled') delete process.env.CC_HAHA_EXPERIMENTAL_COMPACT_TODO
  else process.env.CC_HAHA_EXPERIMENTAL_COMPACT_TODO = '1'
  const description = kind === 'unreviewed' ? compact + ' changed' : compact
  const schema = { name: 'TodoWrite', description, input_schema: { type: 'object' } }
  const tool = { name: 'TodoWrite', shouldDefer: true, isMcp: kind === 'mcp', schema }
  const tools = [{ name: 'ToolSearch' }, tool, ...(kind === 'duplicate' ? [{ ...tool, schema: { ...schema } }] : [])] as unknown as Tools
  countSchemas.mockClear()
  await isToolSearchEnabled(`claude-negative-${kind}`, tools, permissions, [])
  expect(countSchemas).toHaveBeenCalledTimes(1)
  expect(countSchemas.mock.calls[0]![0].map((s: any) => s.description)).toEqual(kind === 'duplicate' ? [description, description] : [description])
  expect(schema.description).toBe(description)
})
