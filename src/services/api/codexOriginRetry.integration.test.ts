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

const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`

async function runFixture(kind: 'recovery' | 'cancel' | 'server') {
  const root = await mkdtemp(join(tmpdir(), 'codex-origin-retry-'))
  const previousFetch = globalThis.fetch
  const globals = globalThis as typeof globalThis & { MACRO?: { BUILD_TIME: string } }
  const oldMacro = globals.MACRO
  const target = join(root, 'result')
  let requests = 0
  let executions = 0
  const timers: ReturnType<typeof setTimeout>[] = []
  const abort = new AbortController()
  const tool = {
    name: 'Write', inputSchema: z.object({ value: z.string() }), maxResultSizeChars: 1000,
    isReadOnly: () => false, isConcurrencySafe: () => false, userFacingName: () => 'Write',
    async call(input: { value: string }) { executions++; await writeFile(target, input.value); return { data: input } },
    mapToolResultToToolResultBlockParam(data: { value: string }, id: string) { return { type: 'tool_result', tool_use_id: id, content: data.value } },
  } as unknown as Tool
  const context = { abortController: abort, messages: [], options: { tools: [tool], mcpClients: [], isNonInteractiveSession: true }, getAppState: () => ({ toolPermissionContext: getEmptyToolPermissionContext(), sessionHooks: new Map(), tasks: {} }), setAppState: () => {}, setToolJSX: () => {}, setInProgressToolUseIDs: () => {} } as unknown as ToolUseContext
  const fakeFetch: typeof fetch = async input => {
    if (String(input) !== OPENAI_CODEX_API_ENDPOINT) throw new Error('unexpected network target')
    requests++
    const currentRequest = requests
    const encoder = new TextEncoder()
    return new Response(new ReadableStream({
      start(controller) {
        const send = (data: string) => { try { controller.enqueue(encoder.encode(data)) } catch {} }
        send(event('response.created', { response: { id: 'fixture', model: 'gpt-5.5', status: 'in_progress' } }))
        if (kind === 'server' && currentRequest === 1) {
          send(event('response.output_item.added', { item: { type: 'web_search_call', id: 'search', status: 'in_progress' } }))
        }
        send(event('response.output_item.added', { item: { type: 'function_call', id: 'item', call_id: 'call', name: 'Write' } }))
        send(event('response.function_call_arguments.delta', { item_id: 'item', delta: currentRequest === 1 ? '{"value":"' : '{"value":"recovered"}' }))
        if (currentRequest > 1) {
          send(event('response.function_call_arguments.done', { item_id: 'item' }))
          send(event('response.completed', { response: { id: 'fixture', model: 'gpt-5.5', status: 'completed', output: [{ type: 'function_call', id: 'item', call_id: 'call', name: 'Write', arguments: '{"value":"recovered"}' }], usage: { input_tokens: 1, output_tokens: 2 } } }))
          controller.close()
        } else {
          if (kind === 'cancel') timers.push(setTimeout(() => abort.abort(), 100))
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
    process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS = '60'
    process.env.CLAUDE_STREAM_FIRST_TOKEN_TIMEOUT_MS = '1000'
    process.env.CLAUDE_STREAM_TOOL_INPUT_MAX_DURATION_MS = '350'
    process.env.CLAUDE_STREAM_MAX_DURATION_MS = '3000'
    process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK = '1'
    process.env.CLAUDE_STREAM_TRANSIENT_RETRY_MAX = '3'
    globalThis.fetch = (async () => { throw new Error('unexpected global network access') }) as typeof fetch
    enableConfigs()
    const seen = []
    const executor = new StreamingToolExecutor([tool], async (_tool, input) => ({ behavior: 'allow', updatedInput: input }), context)
    try {
      for await (const msg of queryModelWithStreaming({
        messages: [createUserMessage({ content: 'fixture' })], systemPrompt: asSystemPrompt([]), thinkingConfig: { type: 'disabled' }, tools: [], signal: abort.signal,
        options: { model: 'gpt-5.5', querySource: 'insights', agents: [], isNonInteractiveSession: true, hasAppendSystemPrompt: false, mcpTools: [], getToolPermissionContext: async () => getEmptyToolPermissionContext(), fetchOverride: fakeFetch },
      })) {
        seen.push(msg)
        if (msg.type === 'assistant') for (const block of msg.message.content) if (block.type === 'tool_use') executor.addTool(block, msg)
      }
    } catch (error) {
      if (!abort.signal.aborted) throw error
    }
    for await (const _ of executor.getRemainingResults()) { /* wait */ }
    return { requests, executions, exists: await Bun.file(target).exists(), content: await Bun.file(target).exists() ? await readFile(target, 'utf8') : null, retries: seen.filter(message => message.type === 'system' && message.subtype === 'streaming_fallback' && message.cause === 'stream_retry').length, cancelled: abort.signal.aborted }
  } finally {
    for (const timer of timers) clearTimeout(timer)
    globalThis.fetch = previousFetch
    if (oldMacro === undefined) delete globals.MACRO; else globals.MACRO = oldMacro
    clearOpenAIOAuthTokenCache()
    await rm(root, { recursive: true, force: true })
  }
}

if (IS_SDK_FIXTURE_CHILD) test('local OAuth adapter retries a stalled tool once and executes only the recovered call', async () => {
  const result = await runFixture('recovery')
  expect(result.requests).toBe(2)
  expect(result.executions).toBe(1)
  expect(result.content).toBe('recovered')
  expect(result.retries).toBe(1)
}, 20_000)

if (IS_SDK_FIXTURE_CHILD) test('local OAuth adapter cancellation does not retry or execute', async () => {
  const result = await runFixture('cancel')
  expect(result.cancelled).toBe(true)
  expect(result.requests).toBe(1)
  expect(result.executions).toBe(0)
  expect(result.exists).toBe(false)
  expect(result.retries).toBe(0)
}, 20_000)

if (IS_SDK_FIXTURE_CHILD) test('local OAuth adapter does not retry after an upstream server tool starts', async () => {
  const result = await runFixture('server')
  expect(result.requests).toBe(1)
  expect(result.executions).toBe(0)
  expect(result.exists).toBe(false)
  expect(result.retries).toBe(0)
}, 20_000)

registerIsolatedSdkFixture(import.meta.url, 3)
