import { IS_SDK_FIXTURE_CHILD, registerIsolatedSdkFixture } from './isolatedSdkFixture.js'
import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getEmptyToolPermissionContext } from '../../Tool.js'
import { enableConfigs } from '../../utils/config.js'
import { asSystemPrompt } from '../../utils/systemPromptType.js'
import { createUserMessage } from '../../utils/messages.js'
import { clearOpenAIOAuthTokenCache } from '../openaiAuth/storage.js'
import { OPENAI_CODEX_API_ENDPOINT } from '../openaiAuth/client.js'
import { queryModelWithStreaming } from './claude.js'
import { APIUserAbortError } from '@anthropic-ai/sdk'

const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`

if (IS_SDK_FIXTURE_CHILD) test('watchdog with upstream SDK abort returns a visible timeout in this fixture', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-settlement-'))
  const originalFetch = globalThis.fetch
  const globals = globalThis as typeof globalThis & { MACRO?: { BUILD_TIME: string } }
  const oldMacro = globals.MACRO
  const keys = ['NODE_ENV', 'CLAUDE_CONFIG_DIR', 'OPENAI_CODEX_OAUTH_FILE', 'CC_HAHA_OPENAI_OAUTH_PROVIDER', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_ENABLE_STREAM_WATCHDOG', 'CLAUDE_STREAM_IDLE_TIMEOUT_MS', 'CLAUDE_STREAM_FIRST_TOKEN_TIMEOUT_MS', 'CLAUDE_STREAM_TOOL_INPUT_MAX_DURATION_MS', 'CLAUDE_STREAM_TRANSIENT_RETRY_MAX', 'CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK'] as const
  const oldEnv = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  let resolveCancel!: () => void
  const cancelPromise = new Promise<void>(resolve => { resolveCancel = resolve })
  let cancelStarted = 0
  let cancelStartedAt = 0
  let cancelCompleted = false
  let requests = 0
  let unexpectedFetches = 0
  let abortEvent = 0
  const fakeFetch: typeof fetch = async (input, init) => {
    if (String(input) !== OPENAI_CODEX_API_ENDPOINT) throw new Error('unexpected target')
    requests++
    const encoder = new TextEncoder()
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(event('response.created', { response: { id: 'fixture', model: 'gpt-5.5', status: 'in_progress' } })))
        controller.enqueue(encoder.encode(event('response.output_item.added', { item: { type: 'function_call', id: 'fixture-tool', call_id: 'fixture-tool', name: 'Write' } })))
        controller.enqueue(encoder.encode(event('response.function_call_arguments.delta', { item_id: 'fixture-tool', delta: '{"value":"' })))
        init?.signal?.addEventListener('abort', () => { abortEvent++; controller.error(new APIUserAbortError()) }, { once: true })
      },
      cancel() {
        cancelStarted++
        cancelStartedAt = performance.now()
        return cancelPromise.then(() => { cancelCompleted = true })
      },
    }), { headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    globals.MACRO = { BUILD_TIME: '' }
    process.env.NODE_ENV = 'production'
    process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
    process.env.OPENAI_CODEX_OAUTH_FILE = join(root, 'oauth.json')
    await writeFile(process.env.OPENAI_CODEX_OAUTH_FILE, JSON.stringify({ accessToken: 'fixture', refreshToken: 'fixture', expiresAt: Date.now() + 3600000 }))
    clearOpenAIOAuthTokenCache()
    process.env.CC_HAHA_OPENAI_OAUTH_PROVIDER = '1'
    delete process.env.ANTHROPIC_API_KEY
    delete process.env.ANTHROPIC_AUTH_TOKEN
    process.env.CLAUDE_ENABLE_STREAM_WATCHDOG = '1'
    process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS = '60'
    process.env.CLAUDE_STREAM_FIRST_TOKEN_TIMEOUT_MS = '1000'
    process.env.CLAUDE_STREAM_TOOL_INPUT_MAX_DURATION_MS = '200'
    process.env.CLAUDE_STREAM_TRANSIENT_RETRY_MAX = '0'
    process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK = '0'
    globalThis.fetch = (async () => { unexpectedFetches++; throw new Error('unexpected network') }) as typeof fetch
    enableConfigs()
    const seen = []
    const start = performance.now()
    for await (const msg of queryModelWithStreaming({
      messages: [createUserMessage({ content: 'fixture' })], systemPrompt: asSystemPrompt([]), thinkingConfig: { type: 'disabled' }, tools: [], signal: new AbortController().signal,
      options: { model: 'gpt-5.5', querySource: 'insights', agents: [], isNonInteractiveSession: true, hasAppendSystemPrompt: false, mcpTools: [], getToolPermissionContext: async () => getEmptyToolPermissionContext(), fetchOverride: fakeFetch },
    })) seen.push(msg)
    const elapsed = performance.now() - start
    console.log('watchdog diagnostic', JSON.stringify({ abortEvent, cancelStarted, cancelCompleted, cancelStartedAt, elapsed, requests, unexpectedFetches, seen }))
    expect(abortEvent).toBe(1)
    expect(cancelStarted).toBe(0)
    expect(elapsed).toBeLessThan(6000)
    expect(requests).toBe(1)
    expect(unexpectedFetches).toBe(0)
    expect(seen.some(message => message.type === 'system' && message.subtype === 'streaming_fallback')).toBe(false)
    expect(seen.some(message => message.type === 'assistant' && message.message.content.some(block => block.type === 'tool_use'))).toBe(false)
    expect(JSON.stringify(seen)).toContain('Tool input generation exceeded')
  } finally {
    resolveCancel()
    globalThis.fetch = originalFetch
    for (const key of keys) { if (oldEnv[key] === undefined) delete process.env[key]; else process.env[key] = oldEnv[key] }
    if (oldMacro === undefined) delete globals.MACRO; else globals.MACRO = oldMacro
    clearOpenAIOAuthTokenCache()
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)

registerIsolatedSdkFixture(import.meta.url, 1)
