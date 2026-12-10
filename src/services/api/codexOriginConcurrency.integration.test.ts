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

if (IS_SDK_FIXTURE_CHILD) test('concurrent OAuth streams retain independent server activity state', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-concurrent-'))
  const originalFetch = globalThis.fetch
  const globals = globalThis as typeof globalThis & { MACRO?: { BUILD_TIME: string } }
  const oldMacro = globals.MACRO
  const keys = ['NODE_ENV', 'CLAUDE_CONFIG_DIR', 'OPENAI_CODEX_OAUTH_FILE', 'CC_HAHA_OPENAI_OAUTH_PROVIDER', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_ENABLE_STREAM_WATCHDOG', 'CLAUDE_STREAM_IDLE_TIMEOUT_MS', 'CLAUDE_STREAM_FIRST_TOKEN_TIMEOUT_MS', 'CLAUDE_STREAM_TOOL_INPUT_MAX_DURATION_MS', 'CLAUDE_STREAM_MAX_DURATION_MS', 'CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK', 'CLAUDE_STREAM_TRANSIENT_RETRY_MAX'] as const
  const oldEnv = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  const counts = { server: 0, clean: 0 }
  const executions = { server: 0, clean: 0 }
  const timers: ReturnType<typeof setTimeout>[] = []
  let unexpectedFetches = 0
  let releaseInitial!: () => void
  const bothStarted = new Promise<void>(resolve => { releaseInitial = resolve })
  const initialStarted = new Set<string>()
  const order: string[] = []
  type Lane = 'server' | 'clean'
  const makeFetch = (lane: Lane): typeof fetch => async input => {
    if (String(input) !== OPENAI_CODEX_API_ENDPOINT) throw new Error('unexpected target')
    const attempt = ++counts[lane]
    if (attempt === 1) {
      initialStarted.add(lane)
      order.push(lane + '-started')
      if (initialStarted.size === 2) releaseInitial()
    }
    const encoder = new TextEncoder()
    return new Response(new ReadableStream({
      async start(controller) {
        const send = (data: string) => { try { controller.enqueue(encoder.encode(data)) } catch {} }
        if (attempt === 1) await bothStarted
        send(event('response.created', { response: { id: lane, model: 'gpt-5.5', status: 'in_progress' } }))
        if (lane === 'server' && attempt === 1) {
          order.push('server-event')
          send(event('response.output_item.added', { item: { type: 'web_search_call', id: 'search', status: 'in_progress' } }))
        }
        send(event('response.output_item.added', { item: { type: 'function_call', id: lane, call_id: lane, name: 'Write' } }))
        send(event('response.function_call_arguments.delta', { item_id: lane, delta: attempt === 1 ? '{"value":"' : '{"value":"recovered"}' }))
        if (attempt > 1) {
          send(event('response.function_call_arguments.done', { item_id: lane }))
          send(event('response.completed', { response: { id: lane, model: 'gpt-5.5', status: 'completed', output: [{ type: 'function_call', id: lane, call_id: lane, name: 'Write', arguments: '{"value":"recovered"}' }], usage: { input_tokens: 1, output_tokens: 2 } } }))
          controller.close()
        } else {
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
    globalThis.fetch = (async () => { unexpectedFetches++; throw new Error('unexpected network') }) as typeof fetch
    enableConfigs()
    async function run(lane: Lane) {
      const abort = new AbortController()
      const target = join(root, lane)
      const tool = {
        name: 'Write', inputSchema: z.object({ value: z.string() }), maxResultSizeChars: 1000,
        isReadOnly: () => false, isConcurrencySafe: () => false, userFacingName: () => 'Write',
        async call(input: { value: string }) { executions[lane]++; await writeFile(target, input.value); return { data: input } },
        mapToolResultToToolResultBlockParam(data: { value: string }, id: string) { return { type: 'tool_result', tool_use_id: id, content: data.value } },
      } as unknown as Tool
      const context = { abortController: abort, messages: [], options: { tools: [tool], mcpClients: [], isNonInteractiveSession: true }, getAppState: () => ({ toolPermissionContext: getEmptyToolPermissionContext(), sessionHooks: new Map(), tasks: {} }), setAppState: () => {}, setToolJSX: () => {}, setInProgressToolUseIDs: () => {} } as unknown as ToolUseContext
      const executor = new StreamingToolExecutor([tool], async (_tool, input) => ({ behavior: 'allow', updatedInput: input }), context)
      const seen = []
      for await (const msg of queryModelWithStreaming({ messages: [createUserMessage({ content: lane })], systemPrompt: asSystemPrompt([]), thinkingConfig: { type: 'disabled' }, tools: [], signal: abort.signal, options: { model: 'gpt-5.5', querySource: 'insights', agents: [], isNonInteractiveSession: true, hasAppendSystemPrompt: false, mcpTools: [], getToolPermissionContext: async () => getEmptyToolPermissionContext(), fetchOverride: makeFetch(lane) } })) {
        seen.push(msg)
        if (msg.type === 'assistant') for (const block of msg.message.content) if (block.type === 'tool_use') executor.addTool(block, msg)
      }
      for await (const _ of executor.getRemainingResults()) { /* wait */ }
      return { exists: await Bun.file(target).exists(), retries: seen.filter(message => message.type === 'system' && message.subtype === 'streaming_fallback' && message.cause === 'stream_retry').length }
    }
    const [server, clean] = await Promise.all([run('server'), run('clean')])
    expect(order.indexOf('server-event')).toBeGreaterThan(order.indexOf('server-started'))
    expect(order.indexOf('server-event')).toBeGreaterThan(order.indexOf('clean-started'))
    expect(counts).toEqual({ server: 1, clean: 2 })
    expect(executions).toEqual({ server: 0, clean: 1 })
    expect(server.exists).toBe(false)
    expect(server.retries).toBe(0)
    expect(clean.exists).toBe(true)
    expect(clean.retries).toBe(1)
    expect(await readFile(join(root, 'clean'), 'utf8')).toBe('recovered')
    expect(unexpectedFetches).toBe(0)
  } finally {
    for (const timer of timers) clearTimeout(timer)
    globalThis.fetch = originalFetch
    for (const key of keys) { if (oldEnv[key] === undefined) delete process.env[key]; else process.env[key] = oldEnv[key] }
    if (oldMacro === undefined) delete globals.MACRO; else globals.MACRO = oldMacro
    clearOpenAIOAuthTokenCache()
    await rm(root, { recursive: true, force: true })
  }
}, 20_000)

registerIsolatedSdkFixture(import.meta.url, 1)
