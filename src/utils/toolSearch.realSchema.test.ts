import { afterAll, expect, mock, test } from 'bun:test'
import type { Tools } from '../Tool.js'

const analyzeModule = { ...await import('./analyzeContext.js') }
const contextModule = { ...await import('./context.js') }
const oldMode = process.env.ENABLE_TOOL_SEARCH
const oldBetas = process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
const countSchemas = mock(async (schemas: any[]) => Object.keys(schemas[0].input_schema.properties).length > 1 ? 200 : 20)
mock.module('./analyzeContext.js', () => ({ ...analyzeModule, countToolSchemasTokens: countSchemas, TOOL_TOKEN_COUNT_OVERHEAD: 0 }))
mock.module('./context.js', () => ({ ...contextModule, getContextWindowForModel: () => 1000 }))
const { isToolSearchEnabled } = await import('./toolSearch.js')
afterAll(() => {
  if (oldMode === undefined) delete process.env.ENABLE_TOOL_SEARCH; else process.env.ENABLE_TOOL_SEARCH = oldMode
  if (oldBetas === undefined) delete process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS; else process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = oldBetas
  mock.module('./analyzeContext.js', () => analyzeModule)
  mock.module('./context.js', () => contextModule)
})

test('auto count observes changed MCP JSON schemas through the real serializer', async () => {
  process.env.ENABLE_TOOL_SEARCH = 'auto:10'
  delete process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
  const makeTools = (properties: Record<string, unknown>) => [
    { name: 'ToolSearch' },
    { name: 'mcp__real_schema_fixture__lookup', isMcp: true, inputJSONSchema: { type: 'object', properties }, prompt: async () => 'fixture description' },
  ] as unknown as Tools
  const small = makeTools({ first: { type: 'string' } })
  const large = makeTools({ first: { type: 'string' }, second: { type: 'string' } })
  const permissions = async () => ({} as any)
  expect(await isToolSearchEnabled('model-fixture', small, permissions, [])).toBe(false)
  expect(await isToolSearchEnabled('model-fixture', large, permissions, [])).toBe(true)
  expect(await isToolSearchEnabled('model-fixture', large, permissions, [])).toBe(true)
  expect(countSchemas).toHaveBeenCalledTimes(2)
})
