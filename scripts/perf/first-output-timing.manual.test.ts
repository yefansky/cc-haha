import { expect, test } from 'bun:test'
import { mkdtemp } from 'node:fs/promises'
import { createSandboxedTestEnvironment } from '../pr/test-environment.js'

const event = (data: object) => `event: ${(data as { type: string }).type}\ndata: ${JSON.stringify(data)}\n\n`

test('measures first output across text, tools, retry, cancellation and subagents', async () => {
  const root = await mkdtemp('G:/tmp/cc-haha-tracking-tests/first-output-')
  const previousEnv = { ...process.env }, previousFetch = globalThis.fetch
  const globals = globalThis as typeof globalThis & { MACRO?: { BUILD_TIME: string } }
  const previousMacro = globals.MACRO
  let mode: 'text' | 'tool' | 'truncated' | 'retry' | 'cancel' = 'text'
  let retryRequests = 0
  let allRequests = 0
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
    allRequests++
    const firstRetryAttempt = mode === 'retry' && ++retryRequests === 1
    const encoder = new TextEncoder()
    let canceled = false
    return new Response(new ReadableStream({ cancel() { canceled = true }, async start(controller) {
      const start = { type: 'message_start', message: { id: 'fixture', type: 'message', role: 'assistant', model: 'test-model', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }
      controller.enqueue(encoder.encode(event(start)))
      await Bun.sleep(250)
      if (canceled) return
      const textMode = mode === 'text' || mode === 'retry' || mode === 'cancel'
      const block = textMode ? { type: 'text', text: '' } : { type: 'tool_use', id: 'tool_1', name: 'Counter', input: {} }
      const delta = textMode ? { type: 'text_delta', text: 'fixture' } : { type: 'input_json_delta', partial_json: '{}' }
      if (firstRetryAttempt) {
        controller.enqueue(encoder.encode(event({ type: 'content_block_start', index: 0, content_block: block })))
        controller.enqueue(encoder.encode(event({ type: 'content_block_delta', index: 0, delta })))
        controller.enqueue(encoder.encode(event({ type: 'error', error: { type: 'api_error', message: 'synthetic transient error' } })))
        controller.close()
        return
      }
      for (const item of [
        { type: 'content_block_start', index: 0, content_block: block },
        { type: 'content_block_delta', index: 0, delta },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: textMode ? 'end_turn' : mode === 'truncated' ? 'max_tokens' : 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } },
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
      CLAUDE_STREAM_TRANSIENT_RETRY_MAX: '1',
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
    for (mode of ['text', 'tool', 'truncated', 'retry'] as const) {
      const timings: Array<{ event: string; ms: number }> = []
      let localTools = 0
      const uiMetrics: number[] = []
      let visibleText: string | null = null
      let retrySignals = 0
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
        if (message.type === 'system' && message.subtype === 'streaming_fallback') retrySignals++
      }
      expect(timings).toHaveLength(mode === 'retry' ? 2 : 1)
      for (const timing of timings) {
        expect(timing.event).toBe(mode === 'text' || mode === 'retry' ? 'content_block_delta' : 'content_block_start')
        expect(timing.ms).toBeGreaterThanOrEqual(150)
      }
      expect(uiMetrics).toEqual(timings.map(timing => timing.ms))
      if (mode === 'retry') { expect(retryRequests).toBe(2); expect(retrySignals).toBe(1) }
      if (mode === 'text') expect(visibleText).toBe('fixture')
      expect(localTools).toBe(mode === 'tool' ? 1 : 0)
    }
    mode = 'cancel'
    const controller = new AbortController(), requestCountBefore = allRequests
    const canceledTimings: number[] = []
    let canceledTools = 0, receivedEnvelope = false
    try {
      for await (const message of queryModelWithStreaming({
        messages: [createUserMessage({ content: 'cancel fixture' })], systemPrompt: asSystemPrompt([]), thinkingConfig: { type: 'disabled' }, tools: [], signal: controller.signal,
        options: { model: 'test-model', querySource: 'insights', agents: [], isNonInteractiveSession: true, hasAppendSystemPrompt: false, mcpTools: [], getToolPermissionContext: async () => getEmptyToolPermissionContext() },
      })) {
        if (message.type === 'stream_event') {
          if (message.ttftMs != null) canceledTimings.push(message.ttftMs)
          if (message.event.type === 'message_start') { receivedEnvelope = true; controller.abort() }
        }
        if (message.type === 'assistant') canceledTools += message.message.content.filter(block => block.type === 'tool_use').length
      }
    } catch (error) { if (!controller.signal.aborted) throw error }
    expect(receivedEnvelope).toBe(true)
    expect(canceledTimings).toEqual([])
    expect(canceledTools).toBe(0)
    expect(allRequests - requestCountBefore).toBe(1)

    mode = 'text'
    const { runAgent } = await import('../../src/tools/AgentTool/runAgent.js')
    const { getDefaultAppState } = await import('../../src/state/AppStateStore.js')
    const { createFileStateCacheWithSizeLimit } = await import('../../src/utils/fileStateCache.js')
    const definition = { agentType: 'fixture-agent', whenToUse: 'fixture', source: 'projectSettings' as const, rawSystemPrompt: 'fixture', getSystemPrompt: () => 'fixture' }
    let state = getDefaultAppState()
    const agentMetrics: number[] = []
    const context = {
      options: { commands: [], tools: [], mcpClients: [], mcpResources: {}, mainLoopModel: 'test-model', thinkingConfig: { type: 'disabled' }, agentDefinitions: { activeAgents: [definition], allAgents: [definition] } },
      abortController: new AbortController(), readFileState: createFileStateCacheWithSizeLimit(),
      getAppState: () => state, setAppState: (update: typeof state | ((prev: typeof state) => typeof state)) => { state = typeof update === 'function' ? update(state) : update },
      setResponseLength: () => {}, updateFileHistoryState: () => {}, messages: [],
      pushApiMetricsEntry: (value: number) => { agentMetrics.push(value) },
    } as unknown as import('../../src/Tool.js').ToolUseContext
    let childText = ''
    for await (const message of runAgent({
      agentDefinition: definition, promptMessages: [createUserMessage({ content: 'child fixture' })], toolUseContext: context,
      canUseTool: (async () => ({ behavior: 'deny', message: 'No tools' })) as never,
      isAsync: false, querySource: 'agent:custom', availableTools: [], model: 'test-model',
      override: { userContext: {}, systemContext: {}, systemPrompt: asSystemPrompt([]) },
    })) {
      if (message.type === 'assistant') childText += message.message.content.filter(block => block.type === 'text').map(block => block.text).join('')
    }
    expect(childText).toContain('fixture')
    expect(agentMetrics).toHaveLength(1)
    expect(agentMetrics[0]).toBeGreaterThanOrEqual(150)
  } finally {
    server.stop(true); globalThis.fetch = previousFetch
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, previousEnv)
    if (previousMacro === undefined) delete globals.MACRO; else globals.MACRO = previousMacro
    console.log(`Synthetic first-output fixture retained: ${root}`)
  }
}, 60000)
