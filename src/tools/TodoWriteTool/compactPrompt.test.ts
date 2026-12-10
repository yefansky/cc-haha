import { afterEach, expect, test } from 'bun:test'
import { toolToAPISchema } from '../../utils/api.js'
import { clearToolSchemaCache } from '../../utils/toolSchemaCache.js'
import { ToolSearchTool } from '../ToolSearchTool/ToolSearchTool.js'
import { isDeferredTool } from '../ToolSearchTool/prompt.js'
import { TodoWriteTool } from './TodoWriteTool.js'
import { compactTodoPrompt } from './compactPrompt.js'
import { PROMPT } from './prompt.js'

const originalFlag = process.env.CC_HAHA_EXPERIMENTAL_COMPACT_TODO
afterEach(() => {
  if (originalFlag === undefined) delete process.env.CC_HAHA_EXPERIMENTAL_COMPACT_TODO
  else process.env.CC_HAHA_EXPERIMENTAL_COMPACT_TODO = originalFlag
  clearToolSchemaCache()
})

test('compact prompt removes only the reviewed examples and preserves all other rules', () => {
  const start = PROMPT.indexOf('## Examples of When to Use the Todo List')
  const end = PROMPT.indexOf('## Task States and Management')
  const compact = compactTodoPrompt(PROMPT)
  expect(start).toBeGreaterThan(0)
  expect(end).toBeGreaterThan(start)
  expect(compact).toBe(PROMPT.slice(0, start) + PROMPT.slice(end))
  expect(Buffer.byteLength(compact)).toBeLessThan(Buffer.byteLength(PROMPT) / 2)
  expect(compact).toContain('ONLY mark a task as completed when you have FULLY accomplished it')
  expect(compact).toContain('activeForm')
})

test('unreviewed prompt changes always fall back unchanged', () => {
  for (const modified of [PROMPT + '\nnew rule', PROMPT.replace('## Task States and Management', '## New task states')]) {
    expect(compactTodoPrompt(modified)).toBe(modified)
  }
})

test('flag is opt-in and real tool schemas preserve all input fields', async () => {
  const options = { getToolPermissionContext: async () => ({} as any), tools: [TodoWriteTool], agents: [], model: 'fixture-model' }
  delete process.env.CC_HAHA_EXPERIMENTAL_COMPACT_TODO
  const standard = await toolToAPISchema(TodoWriteTool, options) as any
  expect(standard.description).toBe(PROMPT)
  process.env.CC_HAHA_EXPERIMENTAL_COMPACT_TODO = '1'
  const sameSession = await toolToAPISchema(TodoWriteTool, options) as any
  expect(sameSession.description).toBe(PROMPT)
  clearToolSchemaCache()
  const compact = await toolToAPISchema(TodoWriteTool, options) as any
  expect(compact.description).toBe(compactTodoPrompt(PROMPT))
  expect(compact.input_schema).toEqual(standard.input_schema)
  expect(compact.name).toBe(standard.name)
  expect(compact.strict).toBe(standard.strict)
})

test('todo execution and completion behavior match with the flag on and off', async () => {
  async function run(flag: string | undefined) {
    if (flag === undefined) delete process.env.CC_HAHA_EXPERIMENTAL_COMPACT_TODO
    else process.env.CC_HAHA_EXPERIMENTAL_COMPACT_TODO = flag
    let state: any = { todos: {} }
    const context: any = { agentId: 'fixture-agent', getAppState: () => state, setAppState: (update: any) => { state = update(state) } }
    const todo = { content: 'Run tests', activeForm: 'Running tests', status: 'in_progress' as const }
    const first = await TodoWriteTool.call({ todos: [todo] }, context, (() => {}) as any, {} as any)
    const firstState = structuredClone(state)
    const second = await TodoWriteTool.call({ todos: [{ ...todo, status: 'completed' }] }, context, (() => {}) as any, {} as any)
    return { first, firstState, second, finalState: state }
  }
  expect(await run('1')).toEqual(await run(undefined))
})

test('tool search can discover TodoWrite with either prompt', async () => {
  expect(isDeferredTool(TodoWriteTool)).toBe(true)
  const previousBetas = process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
  delete process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
  try {
    for (const flag of [undefined, '1']) {
      if (flag === undefined) delete process.env.CC_HAHA_EXPERIMENTAL_COMPACT_TODO
      else process.env.CC_HAHA_EXPERIMENTAL_COMPACT_TODO = flag
      const context: any = { options: { tools: [TodoWriteTool, ToolSearchTool] }, getAppState: () => ({ mcp: { clients: [] } }) }
      const result = await ToolSearchTool.call({ query: 'select:TodoWrite' }, context, (() => {}) as any, {} as any)
      expect(result.data.matches).toEqual(['TodoWrite'])
      expect(ToolSearchTool.mapToolResultToToolResultBlockParam(result.data, 'fixture-call')).toMatchObject({
        content: [{ type: 'tool_reference', tool_name: 'TodoWrite' }],
      })
      clearToolSchemaCache()
      const schema = await toolToAPISchema(TodoWriteTool, { getToolPermissionContext: async () => ({} as any), tools: context.options.tools, agents: [], model: 'fixture-model', deferLoading: true }) as any
      expect(schema.defer_loading).toBe(true)
      expect(schema.description).toBe(flag ? compactTodoPrompt(PROMPT) : PROMPT)
    }
  } finally {
    if (previousBetas === undefined) delete process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
    else process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = previousBetas
  }
})
