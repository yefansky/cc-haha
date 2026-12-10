import { IS_SDK_FIXTURE_CHILD, registerIsolatedSdkFixture } from '../services/api/isolatedSdkFixture.js'
import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { ToolUseContext } from '../Tool.js'
import type { QueryParams } from '../query.js'
import { OPENAI_CODEX_API_ENDPOINT } from '../services/openaiAuth/client.js'

const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`

async function runFixture(serverAction: boolean) {
  const root = await mkdtemp(join(tmpdir(), 'codex-query-'))
  const originalFetch = globalThis.fetch
  const oldCwd = process.cwd()
  const globals = globalThis as typeof globalThis & { MACRO?: { BUILD_TIME: string } }
  const oldMacro = globals.MACRO
  const keys = ['NODE_ENV', 'CLAUDE_CONFIG_DIR', 'OPENAI_CODEX_OAUTH_FILE', 'CC_HAHA_OPENAI_OAUTH_PROVIDER', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_ENABLE_STREAM_WATCHDOG', 'CLAUDE_STREAM_TRANSIENT_RETRY_MAX', 'CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK'] as const
  const oldEnv = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  let requests = 0, unexpectedFetches = 0, microcompactCalls = 0, autocompactCalls = 0
  const timers: ReturnType<typeof setTimeout>[] = []
  const fakeFetch: typeof fetch = async input => {
    if (String(input) !== OPENAI_CODEX_API_ENDPOINT) throw new Error('unexpected target')
    const attempt = ++requests
    const encoder = new TextEncoder()
    return new Response(new ReadableStream({
      start(controller) {
        const send = (type: string, data: object) => controller.enqueue(encoder.encode(event(type, data)))
        send('response.created', { response: { id: 'fixture', model: 'gpt-5.5', status: 'in_progress' } })
        if (attempt > 1) {
          send('response.content_part.added', { output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } })
          send('response.output_text.delta', { output_index: 0, content_index: 0, delta: 'recovered' })
          send('response.output_text.done', { output_index: 0, content_index: 0 })
          send('response.completed', { response: { id: 'fixture', model: 'gpt-5.5', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 2 } } })
          controller.close()
          return
        }
        if (serverAction) send('response.output_item.added', { item: { type: 'web_search_call', id: 'search', status: 'in_progress' } })
        timers.push(setTimeout(() => controller.error(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })), 100))
      },
    }), { headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    globals.MACRO = { BUILD_TIME: '' }
    process.env.NODE_ENV = 'production'
    process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
    process.env.OPENAI_CODEX_OAUTH_FILE = join(root, 'oauth.json')
    await writeFile(process.env.OPENAI_CODEX_OAUTH_FILE, JSON.stringify({ accessToken: 'fixture', refreshToken: 'fixture', expiresAt: Date.now() + 3600000 }))
    process.env.CC_HAHA_OPENAI_OAUTH_PROVIDER = '1'
    delete process.env.ANTHROPIC_API_KEY
    delete process.env.ANTHROPIC_AUTH_TOKEN
    process.env.CLAUDE_ENABLE_STREAM_WATCHDOG = '1'
    process.env.CLAUDE_STREAM_TRANSIENT_RETRY_MAX = '3'
    process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK = '1'
    globalThis.fetch = (async () => { unexpectedFetches++; throw new Error('unexpected network') }) as typeof fetch
    const bootstrap = await import('../bootstrap/state.js')
    bootstrap.setCwdState(root); bootstrap.setOriginalCwd(root); bootstrap.setProjectRoot(root)
    process.chdir(root)
    const { query } = await import('../query.js')
    const { queryModelWithStreaming: callModel } = await import('../services/api/claude.js')
    const { getDefaultAppState } = await import('../state/AppStateStore.js')
    const { createUserMessage } = await import('../utils/messages.js')
    const { asSystemPrompt } = await import('../utils/systemPromptType.js')
    const { enableConfigs } = await import('../utils/config.js')
    const { clearOpenAIOAuthTokenCache } = await import('../services/openaiAuth/storage.js')
    clearOpenAIOAuthTokenCache()
    enableConfigs()
    let state = getDefaultAppState()
    const toolUseContext = {
      options: { commands: [], debug: false, mainLoopModel: 'gpt-5.5', tools: [], verbose: false, thinkingConfig: { type: 'disabled' }, mcpClients: [], mcpResources: {}, isNonInteractiveSession: true, agentDefinitions: { activeAgents: [], allAgents: [] } },
      abortController: new AbortController(), readFileState: new Map(), getAppState: () => state, setAppState: (update: (value: typeof state) => typeof state) => { state = update(state) },
      setInProgressToolUseIDs: () => {}, setResponseLength: () => {}, updateFileHistoryState: () => {}, updateAttributionState: () => {}, messages: [],
    } as unknown as ToolUseContext
    const params: QueryParams = {
      messages: [createUserMessage({ content: 'fixture' })], systemPrompt: asSystemPrompt([]), userContext: {}, systemContext: {}, canUseTool: async (_tool, value) => ({ behavior: 'allow', updatedInput: value }), toolUseContext, querySource: 'sdk', maxTurns: 3,
      deps: {
        callModel: args => callModel({ ...args, options: { ...args.options, fetchOverride: fakeFetch } }),
        microcompact: async messages => { microcompactCalls++; return { messages } },
        autocompact: async () => { autocompactCalls++; return {} },
        uuid: randomUUID,
      },
    }
    const seen = []
    for await (const message of query(params)) seen.push(message)
    const assistants = seen.filter(message => message.type === 'assistant')
    const text = assistants.flatMap(message => message.message.content).filter(block => block.type === 'text').map(block => block.text).join('\n')
    const errors = assistants.filter(message => message.isApiErrorMessage)
    return { requests, unexpectedFetches, microcompactCalls, autocompactCalls, errors: errors.length, text, retries: seen.filter(message => message.type === 'system' && message.subtype === 'streaming_fallback' && message.cause === 'stream_retry').length }
  } finally {
    for (const timer of timers) clearTimeout(timer)
    globalThis.fetch = originalFetch
    for (const key of keys) { if (oldEnv[key] === undefined) delete process.env[key]; else process.env[key] = oldEnv[key] }
    if (oldMacro === undefined) delete globals.MACRO; else globals.MACRO = oldMacro
    process.chdir(oldCwd)
    await rm(root, { recursive: true, force: true })
  }
}

if (IS_SDK_FIXTURE_CHILD) test('query reports unknown external state without replay or extra compaction', async () => {
  const server = await runFixture(true)
  const clean = await runFixture(false)
  expect(server.requests).toBe(1)
  expect(server.unexpectedFetches).toBe(0)
  expect(server.retries).toBe(0)
  expect(server.errors).toBe(1)
  expect(server.text).toMatch(/external state may have changed/i)
  expect(server.text).toMatch(/check.*before.*retry/i)
  expect(clean.requests).toBe(2)
  expect(clean.unexpectedFetches).toBe(0)
  expect(clean.retries).toBe(1)
  expect(clean.errors).toBe(0)
  expect(clean.text).toContain('recovered')
  expect(server.microcompactCalls).toBe(1)
  expect(server.autocompactCalls).toBe(1)
  expect(server.microcompactCalls).toBe(clean.microcompactCalls)
  expect(server.autocompactCalls).toBe(clean.autocompactCalls)
}, 25_000)

registerIsolatedSdkFixture(import.meta.url, 1)
