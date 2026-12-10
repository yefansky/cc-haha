import { IS_SDK_FIXTURE_CHILD, registerIsolatedSdkFixture } from './isolatedSdkFixture.js'
import { expect, test } from 'bun:test'
import { getEmptyToolPermissionContext } from '../../Tool.js'
import { enableConfigs } from '../../utils/config.js'
import { asSystemPrompt } from '../../utils/systemPromptType.js'
import { createUserMessage } from '../../utils/messages.js'
import { queryModelWithStreaming } from './claude.js'
import { createClosedSdkFixture } from './closedSdk.test-fixture.js'

async function run(kind: 'stream-only' | 'wait-for-abort') {
  const originalFetch = globalThis.fetch
  const globals = globalThis as typeof globalThis & { MACRO?: { BUILD_TIME: string } }
  const oldMacro = globals.MACRO
  const fixture = createClosedSdkFixture(kind), controller = new AbortController()
  let unexpectedFetches = 0
  globalThis.fetch = (async () => { unexpectedFetches++; throw new Error('Unexpected global network access') }) as typeof fetch
  globals.MACRO = { BUILD_TIME: '' }
  process.env.ANTHROPIC_API_KEY = 'fixture-only'
  try {
    enableConfigs()
    const seen: any[] = []
    const consuming = (async () => {
      for await (const item of queryModelWithStreaming({
        messages: [createUserMessage({ content: 'synthetic prompt' })], systemPrompt: asSystemPrompt([]),
        thinkingConfig: { type: 'disabled' }, tools: [], signal: controller.signal,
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

registerIsolatedSdkFixture(import.meta.url, 2)
