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

const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`

async function runRace(emitServerEvent: boolean) {
  const root = await mkdtemp(join(tmpdir(), 'codex-queued-race-'))
  const originalFetch = globalThis.fetch
  const originalWeakMapSet = WeakMap.prototype.set
  const capturedStates: Array<{ possibleServerActivity: boolean }> = []
  const globals = globalThis as typeof globalThis & { MACRO?: { BUILD_TIME: string } }
  const oldMacro = globals.MACRO
  const keys = ['NODE_ENV', 'CLAUDE_CONFIG_DIR', 'OPENAI_CODEX_OAUTH_FILE', 'CC_HAHA_OPENAI_OAUTH_PROVIDER', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_ENABLE_STREAM_WATCHDOG', 'CLAUDE_STREAM_IDLE_TIMEOUT_MS', 'CLAUDE_STREAM_FIRST_TOKEN_TIMEOUT_MS', 'CLAUDE_STREAM_TOOL_INPUT_MAX_DURATION_MS', 'CLAUDE_STREAM_MAX_DURATION_MS', 'CLAUDE_STREAM_TRANSIENT_RETRY_MAX', 'CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK'] as const
  const oldEnv = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  const timers: ReturnType<typeof setTimeout>[] = []
  let requests = 0, unexpectedFetches = 0, upstreamAborts = 0, eventQueued = 0
  const fakeFetch: typeof fetch = async (input, init) => {
    if (String(input) !== OPENAI_CODEX_API_ENDPOINT) throw new Error('unexpected target')
    const attempt = ++requests
    const encoder = new TextEncoder()
    return new Response(new ReadableStream({
      start(controller) {
        const send = (data: string) => { try { controller.enqueue(encoder.encode(data)); return true } catch { return false } }
        send(event('response.created', { response: { id: 'fixture', model: 'gpt-5.5', status: 'in_progress' } }))
        send(event('response.output_item.added', { item: { type: 'function_call', id: 'item', call_id: 'call', name: 'Write' } }))
        send(event('response.function_call_arguments.delta', { item_id: 'item', delta: attempt === 1 ? '{"value":"' : '{"value":"recovered"}' }))
        if (attempt > 1) {
          send(event('response.function_call_arguments.done', { item_id: 'item' }))
          send(event('response.completed', { response: { id: 'fixture', model: 'gpt-5.5', status: 'completed', output: [{ type: 'function_call', id: 'item', call_id: 'call', name: 'Write', arguments: '{"value":"recovered"}' }], usage: { input_tokens: 1, output_tokens: 2 } } }))
          controller.close()
          return
        }
        init?.signal?.addEventListener('abort', () => {
          upstreamAborts++
          if (emitServerEvent && send(event('response.output_item.added', { item: { type: 'web_search_call', id: 'search', status: 'in_progress' } }))) eventQueued++
          timers.push(setTimeout(() => { try { controller.close() } catch {} }, 100))
        }, { once: true })
        timers.push(setTimeout(() => { try { controller.close() } catch {} }, 5000))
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
    process.env.CLAUDE_STREAM_TOOL_INPUT_MAX_DURATION_MS = '350'
    process.env.CLAUDE_STREAM_MAX_DURATION_MS = '3000'
    process.env.CLAUDE_STREAM_TRANSIENT_RETRY_MAX = '3'
    process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK = '1'
    globalThis.fetch = (async () => { unexpectedFetches++; throw new Error('unexpected network') }) as typeof fetch
    enableConfigs()
    WeakMap.prototype.set = function (key: object, value: unknown) {
      if (key instanceof Response && key.headers.get('x-cc-haha-openai-codex-stream') === '1' &&
          value !== null && typeof value === 'object' && 'possibleServerActivity' in value && 'settled' in value) {
        capturedStates.push(value as { possibleServerActivity: boolean })
      }
      return originalWeakMapSet.call(this, key, value)
    } as typeof WeakMap.prototype.set
    const seen = []
    for await (const msg of queryModelWithStreaming({
      messages: [createUserMessage({ content: 'fixture' })], systemPrompt: asSystemPrompt([]), thinkingConfig: { type: 'disabled' }, tools: [], signal: new AbortController().signal,
      options: { model: 'gpt-5.5', querySource: 'insights', agents: [], isNonInteractiveSession: true, hasAppendSystemPrompt: false, mcpTools: [], getToolPermissionContext: async () => getEmptyToolPermissionContext(), fetchOverride: fakeFetch },
    })) seen.push(msg)
    return { requests, unexpectedFetches, upstreamAborts, eventQueued, capturedStates: capturedStates.map(state => state.possibleServerActivity), retries: seen.filter(message => message.type === 'system' && message.subtype === 'streaming_fallback' && message.cause === 'stream_retry').length, tools: seen.filter(message => message.type === 'assistant').flatMap(message => message.message.content).filter(block => block.type === 'tool_use').length }
  } finally {
    for (const timer of timers) clearTimeout(timer)
    globalThis.fetch = originalFetch
    WeakMap.prototype.set = originalWeakMapSet
    for (const key of keys) { if (oldEnv[key] === undefined) delete process.env[key]; else process.env[key] = oldEnv[key] }
    if (oldMacro === undefined) delete globals.MACRO; else globals.MACRO = oldMacro
    clearOpenAIOAuthTokenCache()
    await rm(root, { recursive: true, force: true })
  }
}

if (IS_SDK_FIXTURE_CHILD) test('queued server event on abort prevents replay', async () => {
  const result = await runRace(true)
  expect(result.upstreamAborts).toBe(1)
  expect(result.eventQueued).toBe(1)
  expect(result.capturedStates).toEqual([true])
  expect(result.requests).toBe(1)
  expect(result.retries).toBe(0)
  expect(result.tools).toBe(0)
  expect(result.unexpectedFetches).toBe(0)
}, 15_000)

if (IS_SDK_FIXTURE_CHILD) test('abort without queued server event can retry', async () => {
  const result = await runRace(false)
  expect(result.upstreamAborts).toBe(1)
  expect(result.capturedStates).toEqual([false, false])
  expect(result.requests).toBe(2)
  expect(result.retries).toBe(1)
  expect(result.tools).toBe(1)
  expect(result.unexpectedFetches).toBe(0)
}, 15_000)

registerIsolatedSdkFixture(import.meta.url, 2)
