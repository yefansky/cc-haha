import { IS_SDK_FIXTURE_CHILD, registerIsolatedSdkFixture } from './isolatedSdkFixture.js'
import { expect, test } from 'bun:test'
import { getEmptyToolPermissionContext } from '../../Tool.js'
import { enableConfigs } from '../../utils/config.js'
import { asSystemPrompt } from '../../utils/systemPromptType.js'
import { createAssistantMessage, createUserMessage } from '../../utils/messages.js'
import type { Tool } from '../../Tool.js'
import { getToolReferencePaths } from './toolSearchRejectionPolicy.js'
import { queryModelWithStreaming } from './claude.js'
import { createClosedSdkFixture } from './closedSdk.test-fixture.js'

async function run(kind: 'stream-only' | 'wait-for-abort' | 'reject-only' | 'matching-reference-reject', searchMode?: 'true' | 'false') {
  const originalFetch = globalThis.fetch
  const globals = globalThis as typeof globalThis & { MACRO?: { BUILD_TIME: string } }
  const oldMacro = globals.MACRO
  const fixture = createClosedSdkFixture(kind), controller = new AbortController()
  let unexpectedFetches = 0
  globalThis.fetch = (async () => { unexpectedFetches++; throw new Error('Unexpected global network access') }) as typeof fetch
  globals.MACRO = { BUILD_TIME: '' }
  process.env.ANTHROPIC_API_KEY = 'fixture-only'
  if (searchMode !== undefined) process.env.ENABLE_TOOL_SEARCH = searchMode
  const tool = (name: string, extra: object = {}) => ({ name, inputJSONSchema: { type: 'object', properties: {} }, prompt: async () => 'Synthetic tool', ...extra }) as Tool
  const tools = searchMode === undefined ? [] : [tool('ToolSearch'), tool('SyntheticDeferred', { shouldDefer: true })]
  const messages = searchMode === undefined ? [createUserMessage({ content: 'synthetic prompt' })] : [
    createUserMessage({ content: 'synthetic prompt' }),
    createAssistantMessage({ content: [{ type: 'tool_use', id: 'fixture-search', name: 'ToolSearch', input: { query: 'SyntheticDeferred' } }] }),
    createUserMessage({ content: [{ type: 'tool_result', tool_use_id: 'fixture-search', content: [{ type: 'tool_reference', tool_name: 'SyntheticDeferred' }, { type: 'text', text: 'synthetic result' }] }] as never }),
  ]
  try {
    enableConfigs()
    const seen: any[] = []
    const consuming = (async () => {
      for await (const item of queryModelWithStreaming({
        messages, systemPrompt: asSystemPrompt([]),
        thinkingConfig: { type: 'disabled' }, tools, signal: controller.signal,
        options: { model: 'claude-sonnet-4-5', querySource: 'insights', agents: [], isNonInteractiveSession: true, hasAppendSystemPrompt: false, mcpTools: [], getToolPermissionContext: async () => getEmptyToolPermissionContext(), fetchOverride: fixture.fetch },
      })) seen.push(item)
    })()
    if (kind === 'wait-for-abort') {
      const deadline = Date.now() + 5000
      while (!fixture.callCount && Date.now() < deadline) await Bun.sleep(5)
      if (!fixture.callCount) { controller.abort(); await consuming.catch(() => {}); throw new Error('SDK dispatch did not start') }
      controller.abort()
    }
    await consuming.catch(error => { if (!controller.signal.aborted) throw error })
    return { seen, bodies: fixture.requestBodies as any[], calls: fixture.callCount, aborted: fixture.aborted, unexpectedFetches }
  } finally {
    controller.abort(); globalThis.fetch = originalFetch
    if (oldMacro === undefined) delete globals.MACRO; else globals.MACRO = oldMacro
    delete process.env.ANTHROPIC_API_KEY
    delete process.env.ENABLE_TOOL_SEARCH
  }
}

if (IS_SDK_FIXTURE_CHILD) test('real query dispatches one synthetic streaming request through the closed fixture', async () => {
  const result = await run('stream-only')
  expect(result.calls).toBe(1); expect(result.unexpectedFetches).toBe(0)
  expect(result.bodies).toHaveLength(1)
  expect(result.bodies[0].stream).toBe(true)
  expect(result.bodies[0].messages[0].content).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'text', text: 'synthetic prompt' })]))
  expect(result.seen.some(item => item.type === 'assistant' && item.message.content.some((block: any) => block.type === 'text' && block.text === 'fixture'))).toBe(true)
}, 15000)

if (IS_SDK_FIXTURE_CHILD) test('real query cancellation aborts the closed fetch without a second dispatch', async () => {
  const result = await run('wait-for-abort')
  expect(result.calls).toBe(1); expect(result.unexpectedFetches).toBe(0); expect(result.bodies).toHaveLength(1); expect(result.aborted).toBe(true)
}, 15000)

if (IS_SDK_FIXTURE_CHILD) test('real query emits historical tool reference when search is enabled', async () => {
  const result = await run('stream-only', 'true')
  expect(result.calls).toBe(1); expect(result.unexpectedFetches).toBe(0)
  expect(result.bodies[0].tools.some((tool: any) => tool.name === 'ToolSearch')).toBe(true)
  expect(getToolReferencePaths(result.bodies[0].messages)).toEqual(['messages.3.content.0.content.0.type'])
  expect(result.bodies[0].tools.some((tool: any) => tool.name === 'SyntheticDeferred' && tool.defer_loading === true)).toBe(true)
})

if (IS_SDK_FIXTURE_CHILD) test('real query strips historical references when search is disabled', async () => {
  const result = await run('stream-only', 'false')
  expect(result.calls).toBe(1); expect(result.unexpectedFetches).toBe(0)
  expect(result.bodies[0].tools.some((tool: any) => tool.name === 'ToolSearch')).toBe(false)
  expect(getToolReferencePaths(result.bodies[0].messages)).toEqual([])
  expect(JSON.stringify(result.bodies[0].messages)).toContain('synthetic result')
  expect(JSON.stringify(result.bodies[0].messages)).toContain('fixture-search')
  expect(result.bodies[0].tools.some((tool: any) => tool.name === 'SyntheticDeferred' && !tool.defer_loading)).toBe(true)
})

if (IS_SDK_FIXTURE_CHILD) test.each([
  ['matching-reference-reject', 'messages.3.content.0.content.0.type'],
  ['reject-only', 'messages.1.content.0.content.0.type'],
] as const)('real query surfaces %s without automatic replay', async (scenario, rejectedPath) => {
  const result = await run(scenario, 'true')
  expect(result.calls).toBe(1); expect(result.unexpectedFetches).toBe(0)
  expect(getToolReferencePaths(result.bodies[0].messages)).toEqual(['messages.3.content.0.content.0.type'])
  expect(result.seen).toHaveLength(1)
  expect(result.seen[0].type).toBe('assistant')
  expect(result.seen[0].isApiErrorMessage).toBe(true)
  expect(JSON.stringify(result.seen[0])).toContain(rejectedPath)
})

registerIsolatedSdkFixture(import.meta.url, 6)
