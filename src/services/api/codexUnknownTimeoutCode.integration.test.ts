import { IS_SDK_FIXTURE_CHILD, registerIsolatedSdkFixture } from './isolatedSdkFixture.js'
import { expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod/v4'
import { getEmptyToolPermissionContext, type Tool, type ToolUseContext } from '../../Tool.js'
import { enableConfigs } from '../../utils/config.js'
import { asSystemPrompt } from '../../utils/systemPromptType.js'
import { createUserMessage } from '../../utils/messages.js'
import { clearOpenAIOAuthTokenCache } from '../openaiAuth/storage.js'
import { OPENAI_CODEX_API_ENDPOINT } from '../openaiAuth/client.js'
import { queryModelWithStreaming } from './claude.js'
import { StreamingToolExecutor } from '../tools/StreamingToolExecutor.js'
import { classifyRuntimeErrorCode } from '../../server/ws/cliMessageParsing.js'

const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`

async function runFixture(kind: 'recovery' | 'cancel' | 'control-stall' | 'control-disconnect' | 'control-sensitive' | 'control-fallback' | 'server' | 'server-disconnect' | 'server-sensitive' | 'server-fallback' | 'server-empty' | 'server-malformed' | 'server-idle' | 'control-idle' | 'server-max' | 'control-max' | 'server-max-hang' | 'control-max-hang' | 'server-idle-first-hang' | 'control-idle-first-hang' | 'server-cancel') {
  const root = await mkdtemp(join(tmpdir(), 'codex-origin-retry-'))
  const previousFetch = globalThis.fetch
  const envKeys = ['NODE_ENV', 'CLAUDE_CONFIG_DIR', 'OPENAI_CODEX_OAUTH_FILE', 'CC_HAHA_OPENAI_OAUTH_PROVIDER', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_ENABLE_STREAM_WATCHDOG', 'CLAUDE_STREAM_IDLE_TIMEOUT_MS', 'CLAUDE_STREAM_FIRST_TOKEN_TIMEOUT_MS', 'CLAUDE_STREAM_TOOL_INPUT_MAX_DURATION_MS', 'CLAUDE_STREAM_MAX_DURATION_MS', 'CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK', 'CLAUDE_STREAM_TRANSIENT_RETRY_MAX'] as const
  const previousEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]))
  const globals = globalThis as typeof globalThis & { MACRO?: { BUILD_TIME: string } }
  const oldMacro = globals.MACRO
  const target = join(root, 'result')
  let requests = 0
  let unexpectedFetches = 0
  let fallbacks = 0
  let executions = 0
  let upstreamAbortElapsed: number | undefined
  const timers: ReturnType<typeof setTimeout>[] = []
  const abort = new AbortController()
  const tool = {
    name: 'Write', inputSchema: z.object({ value: z.string() }), maxResultSizeChars: 1000,
    isReadOnly: () => false, isConcurrencySafe: () => false, userFacingName: () => 'Write',
    async call(input: { value: string }) { executions++; await writeFile(target, input.value); return { data: input } },
    mapToolResultToToolResultBlockParam(data: { value: string }, id: string) { return { type: 'tool_result', tool_use_id: id, content: data.value } },
  } as unknown as Tool
  const context = { abortController: abort, messages: [], options: { tools: [tool], mcpClients: [], isNonInteractiveSession: true }, getAppState: () => ({ toolPermissionContext: getEmptyToolPermissionContext(), sessionHooks: new Map(), tasks: {} }), setAppState: () => {}, setToolJSX: () => {}, setInProgressToolUseIDs: () => {} } as unknown as ToolUseContext
  const fakeFetch: typeof fetch = async (input, init) => {
    if (String(input) !== OPENAI_CODEX_API_ENDPOINT) throw new Error('unexpected network target')
    requests++
    const currentRequest = requests
    const requestStarted = performance.now()
    const encoder = new TextEncoder()
    return new Response(new ReadableStream({
      start(controller) {
        const send = (data: string) => { try { controller.enqueue(encoder.encode(data)) } catch {} }
        send(event('response.created', { response: { id: 'fixture', model: 'gpt-5.5', status: 'in_progress' } }))
        if (kind.startsWith('server') && currentRequest === 1) {
          send(event('response.output_item.added', { item: { type: 'web_search_call', id: 'search', status: 'in_progress' } }))
        }
        if (kind.includes('-idle') || kind.includes('-max')) {
          if (kind.endsWith('-hang')) init?.signal?.addEventListener('abort', () => { upstreamAbortElapsed = performance.now() - requestStarted }, { once: true })
          if (kind.endsWith('-max')) init?.signal?.addEventListener('abort', () => { try { controller.close() } catch {} }, { once: true })
          send(event('response.content_part.added', { output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } }))
          send(event('response.output_text.delta', { output_index: 0, content_index: 0, delta: 'fixture' }))
          if (kind.includes('-max')) {
            for (const ms of [40, 80, 120, 160, 200, 240, 280, 320, 360, 400, 440, 480]) {
              timers.push(setTimeout(() => send(event('response.output_text.delta', { output_index: 0, content_index: 0, delta: '.' })), ms))
            }
          }
          timers.push(setTimeout(() => { try { controller.close() } catch {} }, 1500))
          return
        }
        if (currentRequest === 1 && (kind === 'control-fallback' || kind === 'server-fallback')) {
          timers.push(setTimeout(() => controller.error(new Error('fixture nonretryable failure')), 100))
          return
        }
        if (currentRequest === 1 && (kind === 'control-disconnect' || kind === 'control-sensitive' || kind === 'server-disconnect' || kind === 'server-sensitive')) {
          timers.push(setTimeout(() => controller.error(Object.assign(new Error(kind.endsWith('-sensitive') ? 'socket hang up fixture-sensitive-identifier-4e3b' : 'socket hang up'), { code: 'ECONNRESET' })), 100))
          return
        }
        if (currentRequest === 1 && kind === 'server-empty') {
          timers.push(setTimeout(() => controller.close(), 100))
          return
        }
        if (currentRequest === 1 && kind === 'server-malformed') {
          send('event: response.output_item.added\ndata: {not-json}\n\n')
          timers.push(setTimeout(() => controller.close(), 100))
          return
        }
        send(event('response.output_item.added', { item: { type: 'function_call', id: 'item', call_id: 'call', name: 'Write' } }))
        send(event('response.function_call_arguments.delta', { item_id: 'item', delta: currentRequest === 1 ? '{"value":"' : '{"value":"recovered"}' }))
        if (currentRequest > 1) {
          send(event('response.function_call_arguments.done', { item_id: 'item' }))
          send(event('response.completed', { response: { id: 'fixture', model: 'gpt-5.5', status: 'completed', output: [{ type: 'function_call', id: 'item', call_id: 'call', name: 'Write', arguments: '{"value":"recovered"}' }], usage: { input_tokens: 1, output_tokens: 2 } } }))
          controller.close()
        } else {
          if (kind === 'cancel' || kind === 'server-cancel') timers.push(setTimeout(() => abort.abort(), 100))
          timers.push(setTimeout(() => { try { controller.close() } catch {} }, 1500))
        }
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
    process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS = kind.includes('-max') ? '1000' : kind.includes('-idle-first') ? '100' : '60'
    process.env.CLAUDE_STREAM_FIRST_TOKEN_TIMEOUT_MS = '1000'
    process.env.CLAUDE_STREAM_TOOL_INPUT_MAX_DURATION_MS = '350'
    process.env.CLAUDE_STREAM_MAX_DURATION_MS = kind.includes('-max') ? '250' : kind.includes('-idle-first') ? '700' : '3000'
    process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK = kind.endsWith('-fallback') ? '0' : '1'
    process.env.CLAUDE_STREAM_TRANSIENT_RETRY_MAX = kind === 'control-stall' || kind === 'control-sensitive' || kind.includes('-idle') || kind.includes('-max') ? '0' : '3'
    globalThis.fetch = (async () => { unexpectedFetches++; throw new Error('unexpected global network access') }) as typeof fetch
    enableConfigs()
    const seen = []
    const executor = new StreamingToolExecutor([tool], async (_tool, input) => ({ behavior: 'allow', updatedInput: input }), context)
    let threw = false
    try {
      for await (const msg of queryModelWithStreaming({
        messages: [createUserMessage({ content: 'fixture' })], systemPrompt: asSystemPrompt([]), thinkingConfig: { type: 'disabled' }, tools: [], signal: abort.signal,
        options: { model: 'gpt-5.5', querySource: 'insights', agents: [], isNonInteractiveSession: true, hasAppendSystemPrompt: false, mcpTools: [], getToolPermissionContext: async () => getEmptyToolPermissionContext(), fetchOverride: fakeFetch, onStreamingFallback: () => { fallbacks++ } },
      })) {
        seen.push(msg)
        if (msg.type === 'assistant') for (const block of msg.message.content) if (block.type === 'tool_use') executor.addTool(block, msg)
      }
    } catch (error) {
      threw = true
      if (!abort.signal.aborted) throw error
    }
    for await (const _ of executor.getRemainingResults()) { /* wait */ }
    const errors = seen.filter(message => message.type === 'assistant' && 'isApiErrorMessage' in message && message.isApiErrorMessage).flatMap(message => message.message.content).filter(block => block.type === 'text').map(block => block.text).join('\n')
    const errorDetails = seen.filter(message => message.type === 'assistant' && 'isApiErrorMessage' in message && message.isApiErrorMessage).map(message => message.errorDetails ?? '').join('\n')
    return { requests, unexpectedFetches, executions, upstreamAbortElapsed, exists: await Bun.file(target).exists(), content: await Bun.file(target).exists() ? await readFile(target, 'utf8') : null, retries: seen.filter(message => message.type === 'system' && message.subtype === 'streaming_fallback' && message.cause === 'stream_retry').length, fallbackEvents: seen.filter(message => message.type === 'system' && message.subtype === 'streaming_fallback' && message.cause === 'stream_error').length, fallbacks, cancelled: abort.signal.aborted, threw, errors, errorDetails }
  } finally {
    for (const timer of timers) clearTimeout(timer)
    globalThis.fetch = previousFetch
    for (const key of envKeys) { if (previousEnv[key] === undefined) delete process.env[key]; else process.env[key] = previousEnv[key] }
    if (oldMacro === undefined) delete globals.MACRO; else globals.MACRO = oldMacro
    clearOpenAIOAuthTokenCache()
    await rm(root, { recursive: true, force: true })
  }
}

if (IS_SDK_FIXTURE_CHILD) test('observed server action preserves tool-input timeout classification', async () => {
  const result = await runFixture('server')
  expect(result.requests).toBe(1)
  expect(result.unexpectedFetches).toBe(0)
  expect(result.executions).toBe(0)
  expect(result.errors).toMatch(/external state may have changed/i)
  expect(classifyRuntimeErrorCode(result.errors, 'unknown')).toBe('STREAM_TOOL_INPUT_DURATION')
}, 20_000)

if (IS_SDK_FIXTURE_CHILD) test('ordinary tool-input timeout classification remains intact', async () => {
  const result = await runFixture('control-stall')
  expect(result.requests).toBe(1)
  expect(result.unexpectedFetches).toBe(0)
  expect(result.executions).toBe(0)
  expect(classifyRuntimeErrorCode(result.errors, 'unknown')).toBe('STREAM_TOOL_INPUT_DURATION')
}, 20_000)

if (IS_SDK_FIXTURE_CHILD) test.each([
  ['server-idle', 'STREAM_IDLE_TIMEOUT'], ['control-idle', 'STREAM_IDLE_TIMEOUT'],
  ['server-max', 'STREAM_MAX_DURATION'], ['control-max', 'STREAM_MAX_DURATION'],
] as const)('%s retains its actual watchdog classification', async (kind, expected) => {
  const result = await runFixture(kind)
  expect(result.requests).toBe(1)
  expect(result.unexpectedFetches).toBe(0)
  expect(result.executions).toBe(0)
  expect(result.retries).toBe(0)
  expect(result.fallbacks).toBe(0)
  if (kind.startsWith('server')) expect(result.errors).toMatch(/external state may have changed/i)
  expect(classifyRuntimeErrorCode(result.errors, 'unknown')).toBe(expected)
}, 20_000)

if (IS_SDK_FIXTURE_CHILD) test('user cancellation after server activity does not emit an error or retry', async () => {
  const result = await runFixture('server-cancel')
  expect(result.cancelled).toBe(true)
  expect(result.requests).toBe(1)
  expect(result.unexpectedFetches).toBe(0)
  expect(result.executions).toBe(0)
  expect(result.retries).toBe(0)
  expect(result.fallbacks).toBe(0)
  expect(result.errors).toBe('')
}, 20_000)

if (IS_SDK_FIXTURE_CHILD) test.each(['server-max-hang', 'control-max-hang'] as const)('%s preserves the first max-duration timeout while upstream does not immediately stop', async kind => {
  const result = await runFixture(kind)
  expect(result.requests).toBe(1)
  expect(result.unexpectedFetches).toBe(0)
  expect(result.executions).toBe(0)
  expect(result.retries).toBe(0)
  expect(result.fallbacks).toBe(0)
  expect(result.upstreamAbortElapsed).toBeDefined()
  expect(result.upstreamAbortElapsed!).toBeLessThan(800)
  expect(classifyRuntimeErrorCode(result.errors, 'unknown')).toBe('STREAM_MAX_DURATION')
}, 20_000)

if (IS_SDK_FIXTURE_CHILD) test.each(['server-idle-first-hang', 'control-idle-first-hang'] as const)('%s preserves the first idle timeout while upstream does not immediately stop', async kind => {
  const result = await runFixture(kind)
  expect(result.requests).toBe(1)
  expect(result.unexpectedFetches).toBe(0)
  expect(result.executions).toBe(0)
  expect(result.retries).toBe(0)
  expect(result.fallbacks).toBe(0)
  expect(result.upstreamAbortElapsed).toBeDefined()
  expect(result.upstreamAbortElapsed!).toBeLessThan(500)
  expect(classifyRuntimeErrorCode(result.errors, 'unknown')).toBe('STREAM_IDLE_TIMEOUT')
}, 20_000)

registerIsolatedSdkFixture(import.meta.url, 11)
