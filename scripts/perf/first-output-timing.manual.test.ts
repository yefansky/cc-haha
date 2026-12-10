import { expect, test } from 'bun:test'
import { mkdtemp } from 'node:fs/promises'
import { createSandboxedTestEnvironment } from '../pr/test-environment.js'

const event = (data: object) => `event: ${(data as { type: string }).type}\ndata: ${JSON.stringify(data)}\n\n`

test('measures first generated content after protocol envelope without releasing truncated tools', async () => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/first-output-')
  const previousEnv = { ...process.env }, previousFetch = globalThis.fetch
  const globals = globalThis as typeof globalThis & { MACRO?: { BUILD_TIME: string } }
  const previousMacro = globals.MACRO
  let mode: 'text' | 'tool' | 'truncated' = 'text'
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
    const encoder = new TextEncoder()
    return new Response(new ReadableStream({ async start(controller) {
      const start = { type: 'message_start', message: { id: 'fixture', type: 'message', role: 'assistant', model: 'test-model', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }
      controller.enqueue(encoder.encode(event(start)))
      await Bun.sleep(250)
      const block = mode === 'text' ? { type: 'text', text: '' } : { type: 'tool_use', id: 'tool_1', name: 'Counter', input: {} }
      const delta = mode === 'text' ? { type: 'text_delta', text: 'fixture' } : { type: 'input_json_delta', partial_json: '{}' }
      for (const item of [
        { type: 'content_block_start', index: 0, content_block: block },
        { type: 'content_block_delta', index: 0, delta },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: mode === 'text' ? 'end_turn' : mode === 'truncated' ? 'max_tokens' : 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ]) controller.enqueue(encoder.encode(event(item)))
      controller.close()
    } }), { headers: { 'content-type': 'text/event-stream' } })
  } })
  try {
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, createSandboxedTestEnvironment(root, {
      NODE_ENV: 'production', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`,
      ANTHROPIC_API_KEY: 'fixture-key', CLAUDE_CODE_MAX_RETRIES: '0',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1',
    }, previousEnv))
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.port !== String(server.port)) throw new Error('Non-loopback fetch blocked by fixture')
      return previousFetch(input, init)
    }) as typeof fetch
    globals.MACRO = { BUILD_TIME: '' }
    const { queryModelWithStreaming } = await import('../../src/services/api/claude.js')
    const { getEmptyToolPermissionContext } = await import('../../src/Tool.js')
    const { createUserMessage, handleMessageFromStream } = await import('../../src/utils/messages.js')
    const { asSystemPrompt } = await import('../../src/utils/systemPromptType.js')
    const { enableConfigs } = await import('../../src/utils/config.js')
    enableConfigs()
    for (mode of ['text', 'tool', 'truncated'] as const) {
      const timings: Array<{ event: string; ms: number }> = []
      let localTools = 0
      const uiMetrics: number[] = []
      let visibleText: string | null = null
      for await (const message of queryModelWithStreaming({
        messages: [createUserMessage({ content: 'fixture' })], systemPrompt: asSystemPrompt([]), thinkingConfig: { type: 'disabled' }, tools: [], signal: new AbortController().signal,
        options: { model: 'test-model', querySource: 'insights', agents: [], isNonInteractiveSession: true, hasAppendSystemPrompt: false, mcpTools: [], getToolPermissionContext: async () => getEmptyToolPermissionContext() },
      })) {
        if (message.type === 'stream_event') {
          if (message.ttftMs != null) timings.push({ event: message.event.type, ms: message.ttftMs })
          handleMessageFromStream(message, () => {}, () => {}, () => {}, () => {}, undefined, undefined,
            metric => { uiMetrics.push(metric.ttftMs) }, update => { visibleText = update(visibleText) })
        }
        if (message.type === 'assistant') localTools += message.message.content.filter(block => block.type === 'tool_use').length
      }
      expect(timings).toHaveLength(1)
      expect(timings[0]!.event).toBe(mode === 'text' ? 'content_block_delta' : 'content_block_start')
      expect(timings[0]!.ms).toBeGreaterThanOrEqual(150)
      expect(uiMetrics).toEqual([timings[0]!.ms])
      if (mode === 'text') expect(visibleText).toBe('fixture')
      expect(localTools).toBe(mode === 'tool' ? 1 : 0)
    }
  } finally {
    server.stop(true); globalThis.fetch = previousFetch
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, previousEnv)
    if (previousMacro === undefined) delete globals.MACRO; else globals.MACRO = previousMacro
    console.log(`Synthetic first-output fixture retained: ${root}`)
  }
}, 60000)
