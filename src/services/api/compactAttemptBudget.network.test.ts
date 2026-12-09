import { IS_SDK_FIXTURE_CHILD, registerIsolatedSdkFixture } from './isolatedSdkFixture.js'
import { expect, test } from 'bun:test'
import { createCompactAttemptBudget } from './compactAttemptBudget.js'
import { queryModelWithoutStreaming } from './claude.js'
import { asSystemPrompt } from '../../utils/systemPromptType.js'
import { createUserMessage } from '../../utils/messages.js'
import { getEmptyToolPermissionContext } from '../../Tool.js'
import { enableConfigs } from '../../utils/config.js'

if (IS_SDK_FIXTURE_CHILD) test('mock network counts shared budget across independent requests', async () => {
  const requests: string[] = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
    requests.push(new URL(req.url).pathname)
    return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'synthetic rejection' } }), { status: 400, headers: { 'content-type': 'application/json' } })
  } })
  const old = { ...process.env }
  const globals = globalThis as any
  const previousMacro = globals.MACRO
  try {
    globals.MACRO = { BUILD_TIME: '' }
    process.env.NODE_ENV = 'production'
    process.env.CLAUDE_CONFIG_DIR = 'G:/tmp/cc-haha-tracking-tests/config'
    process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${server.port}`
    process.env.ANTHROPIC_API_KEY = 'fake-loopback-key'
    delete process.env.ANTHROPIC_AUTH_TOKEN
    delete process.env.CLAUDE_CODE_USE_BEDROCK
    delete process.env.CLAUDE_CODE_USE_VERTEX
    delete process.env.CLAUDE_CODE_USE_FOUNDRY
    enableConfigs()
    const budget = createCompactAttemptBudget(2)
    for (let i = 0; i < 3; i++) {
      await queryModelWithoutStreaming({
        messages: [createUserMessage({ content: 'synthetic' })], systemPrompt: asSystemPrompt([]),
        thinkingConfig: { type: 'disabled' }, tools: [], signal: new AbortController().signal,
        options: { model: 'claude-sonnet-4-5', querySource: 'compact', agents: [], mcpTools: [],
          isNonInteractiveSession: true, hasAppendSystemPrompt: false, getToolPermissionContext: async () => getEmptyToolPermissionContext(), compactAttemptBudget: budget },
      })
    }
    expect(requests).toHaveLength(2)
    expect(budget.remaining).toBe(0)
    expect(String(budget.lastError)).toContain('synthetic rejection')
    requests.length = 0
    process.env.CLAUDE_CODE_USE_AZURE_OPENAI = '1'
    process.env.AZURE_OPENAI_BASE_URL = `http://127.0.0.1:${server.port}`
    process.env.AZURE_OPENAI_API_KEY = 'fake-azure-key'
    const azureBudget = createCompactAttemptBudget(1)
    for (let i = 0; i < 2; i++) {
      await queryModelWithoutStreaming({
        messages: [createUserMessage({ content: 'synthetic' })], systemPrompt: asSystemPrompt([]),
        thinkingConfig: { type: 'disabled' }, tools: [], signal: new AbortController().signal,
        options: { model: 'test-model', querySource: 'compact', agents: [], mcpTools: [],
          isNonInteractiveSession: true, hasAppendSystemPrompt: false, getToolPermissionContext: async () => getEmptyToolPermissionContext(), compactAttemptBudget: azureBudget },
      })
    }
    expect(requests).toHaveLength(1)
    expect(requests[0]).toContain('/openai/responses')
    expect(azureBudget.remaining).toBe(0)
    expect(String(azureBudget.lastError)).toContain('400')
    const azureCancelled = new AbortController()
    azureCancelled.abort()
    const untouched = createCompactAttemptBudget(1)
    try {
      await queryModelWithoutStreaming({
        messages: [createUserMessage({ content: 'synthetic' })], systemPrompt: asSystemPrompt([]),
        thinkingConfig: { type: 'disabled' }, tools: [], signal: azureCancelled.signal,
        options: { model: 'test-model', querySource: 'compact', agents: [], mcpTools: [], isNonInteractiveSession: true,
          hasAppendSystemPrompt: false, getToolPermissionContext: async () => getEmptyToolPermissionContext(), compactAttemptBudget: untouched },
      })
    } catch { /* cancellation may reject */ }
    expect(requests).toHaveLength(1)
    expect(untouched.remaining).toBe(1)
    const azureInFlightAbort = new AbortController()
    const azureInFlightBudget = createCompactAttemptBudget(3)
    let azureSeen!: () => void
    let azureRequests = 0
    const azureStarted = new Promise<void>(resolve => { azureSeen = resolve })
    const azureHanging = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch() {
      azureRequests++
      azureSeen()
      return await new Promise<Response>(() => {})
    } })
    try {
      process.env.AZURE_OPENAI_BASE_URL = `http://127.0.0.1:${azureHanging.port}`
      const pending = queryModelWithoutStreaming({
        messages: [createUserMessage({ content: 'synthetic' })], systemPrompt: asSystemPrompt([]),
        thinkingConfig: { type: 'disabled' }, tools: [], signal: azureInFlightAbort.signal,
        options: { model: 'test-model', querySource: 'compact', agents: [], mcpTools: [], isNonInteractiveSession: true,
          hasAppendSystemPrompt: false, getToolPermissionContext: async () => getEmptyToolPermissionContext(), compactAttemptBudget: azureInFlightBudget },
      }).catch(error => error)
      await azureStarted
      azureInFlightAbort.abort()
      await pending
      expect(azureRequests).toBe(1)
      expect(azureInFlightBudget.remaining).toBe(2)
    } finally { azureHanging.stop(true) }


    delete process.env.CLAUDE_CODE_USE_AZURE_OPENAI
    requests.length = 0
    const first = createCompactAttemptBudget(1), second = createCompactAttemptBudget(1)
    const query = (compactAttemptBudget?: ReturnType<typeof createCompactAttemptBudget>) => queryModelWithoutStreaming({
      messages: [createUserMessage({ content: 'synthetic' })], systemPrompt: asSystemPrompt([]),
      thinkingConfig: { type: 'disabled' }, tools: [], signal: new AbortController().signal,
      options: { model: 'claude-sonnet-4-5', querySource: 'compact', agents: [], mcpTools: [],
        isNonInteractiveSession: true, hasAppendSystemPrompt: false, getToolPermissionContext: async () => getEmptyToolPermissionContext(), compactAttemptBudget },
    })
    await Promise.all([query(first), query(second)])
    expect(requests).toHaveLength(2)
    await Promise.all([query(first), query(second)])
    expect(requests).toHaveLength(2)
    await query()
    expect(requests).toHaveLength(3)
    const cancelled = new AbortController()
    cancelled.abort()
    const cancelBudget = createCompactAttemptBudget(1)
    try {
      await queryModelWithoutStreaming({
        messages: [createUserMessage({ content: 'synthetic' })], systemPrompt: asSystemPrompt([]),
        thinkingConfig: { type: 'disabled' }, tools: [], signal: cancelled.signal,
        options: { model: 'claude-sonnet-4-5', querySource: 'compact', agents: [], mcpTools: [],
          isNonInteractiveSession: true, hasAppendSystemPrompt: false, getToolPermissionContext: async () => getEmptyToolPermissionContext(), compactAttemptBudget: cancelBudget },
      })
    } catch { /* cancellation may be surfaced as a rejected query */ }
    expect(requests).toHaveLength(3)
    expect(cancelBudget.remaining).toBe(1)
    const runningAbort = new AbortController()
    const runningBudget = createCompactAttemptBudget(3)
    let runningRequests = 0
    let sawRequest!: () => void
    const requestSeen = new Promise<void>(resolve => { sawRequest = resolve })
    const hanging = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
      runningRequests++
      sawRequest()
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode('event: message_start\ndata: {"type":"message_start","message":{"id":"mock","type":"message","role":"assistant","model":"claude-sonnet-4-5","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\n'))
      } }), { headers: { 'content-type': 'text/event-stream' } })
    } })
    try {
      process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${hanging.port}`
      const inFlight = queryModelWithoutStreaming({
        messages: [createUserMessage({ content: 'synthetic' })], systemPrompt: asSystemPrompt([]),
        thinkingConfig: { type: 'disabled' }, tools: [], signal: runningAbort.signal,
        options: { model: 'claude-sonnet-4-5', querySource: 'compact', agents: [], mcpTools: [], isNonInteractiveSession: true,
          hasAppendSystemPrompt: false, getToolPermissionContext: async () => getEmptyToolPermissionContext(), compactAttemptBudget: runningBudget },
      }).catch(error => error)
      await requestSeen
      runningAbort.abort()
      await inFlight
      expect(runningRequests).toBe(1)
      expect(runningBudget.remaining).toBe(2)
    } finally { hanging.stop(true) }




  } finally {
    server.stop(true)
    for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k]
    Object.assign(process.env, old)
    if (previousMacro === undefined) delete globals.MACRO; else globals.MACRO = previousMacro
  }
}, 30000)

registerIsolatedSdkFixture(import.meta.url, 1)
