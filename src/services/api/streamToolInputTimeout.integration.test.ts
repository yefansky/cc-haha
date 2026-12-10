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
import { queryModelWithStreaming } from './claude.js'
import { StreamingToolExecutor } from '../tools/StreamingToolExecutor.js'
import { markOpenAICodexStreamResponse } from '../openaiAuth/streamPolicy.js'

function event(type: string, data: object) { return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n` }
const begin = [
  event('message_start', { type: 'message_start', message: { id: 'timeout-fixture', type: 'message', role: 'assistant', model: 'deepseek-v4-flash', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }),
  event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'fixture-tool', name: 'Write', input: {} } }),
].join('')
const delta = (index: number, json: string) => event('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json } })
const end = [event('content_block_stop', { type: 'content_block_stop', index: 0 }), event('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 2 } }), event('message_stop', { type: 'message_stop' })].join('')

type FixtureKind =
  | 'slow' | 'stall' | 'cancel' | 'change' | 'server' | 'zero' | 'invalid'
  | 'generic-stall' | 'spoof-recover' | 'codex-recover' | 'codex-valid-recover' | 'codex-stall'
  | 'codex-empty' | 'codex-server' | 'codex-cancel' | 'codex-mixed'
  | 'codex-completed' | 'codex-disabled' | 'codex-empty-fallback'
  | 'codex-server-fallback' | 'codex-stall-fallback'

async function runFixture(kind: FixtureKind) {
  const root = await mkdtemp(join(tmpdir(), 'tool-timeout-'))
  const keys = ['NODE_ENV','CLAUDE_CONFIG_DIR','ANTHROPIC_BASE_URL','ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','ANTHROPIC_MODEL','CLAUDE_ENABLE_STREAM_WATCHDOG','CLAUDE_STREAM_IDLE_TIMEOUT_MS','CLAUDE_STREAM_FIRST_TOKEN_TIMEOUT_MS','CLAUDE_STREAM_MAX_DURATION_MS','CLAUDE_STREAM_TOOL_INPUT_MAX_DURATION_MS','CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK','CLAUDE_STREAM_TRANSIENT_RETRY_MAX'] as const
  const old = Object.fromEntries(keys.map(k => [k, process.env[k]]))
  const globals = globalThis as typeof globalThis & { MACRO?: { BUILD_TIME: string } }
  const oldMacro = globals.MACRO
  const originalFetch = globalThis.fetch
  const abort = new AbortController()
  let requests = 0
  let executions = 0
  const target = join(root, 'tool-output')
  const tool = {
    name: 'Write', inputSchema: z.object({ value: z.string() }), maxResultSizeChars: 1000,
    isReadOnly: () => false, isConcurrencySafe: () => false, userFacingName: () => 'Write',
    async call(input: { value: string }) { executions++; await writeFile(target, input.value); return { data: input } },
    mapToolResultToToolResultBlockParam(data: { value: string }, id: string) { return { type: 'tool_result', tool_use_id: id, content: data.value } },
  } as unknown as Tool
  const context = { abortController: abort, messages: [], options: { tools: [tool], mcpClients: [], isNonInteractiveSession: true }, getAppState: () => ({ toolPermissionContext: getEmptyToolPermissionContext(), sessionHooks: new Map(), tasks: {} }), setAppState: () => {}, setToolJSX: () => {}, setInProgressToolUseIDs: () => {} } as unknown as ToolUseContext
  const timers: ReturnType<typeof setTimeout>[] = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
    requests++
    const encoder = new TextEncoder()
    return new Response(new ReadableStream({ start(controller) {
      const send = (data: string) => { try { controller.enqueue(encoder.encode(data)) } catch {} }
      if ((kind === 'codex-recover' || kind === 'codex-valid-recover' || kind === 'spoof-recover') && requests > 1) {
        send(begin + delta(0, '{"value":"recovered"}') + end)
        controller.close()
        return
      }
      if (kind === 'codex-completed') {
        send(begin + delta(0, '{"value":"first"}') + event('content_block_stop', { type: 'content_block_stop', index: 0 }))
        send(event('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'second-tool', name: 'Write', input: {} } }) + delta(1, '{"value":"'))
      } else {
        send(begin + (kind === 'codex-empty' || kind === 'codex-empty-fallback' ? '' : delta(0, kind === 'codex-valid-recover' ? '{"value":"first"}' : '{"value":"')))
      }
      if (kind === 'codex-mixed') {
        send(event('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'empty-tool', name: 'Write', input: {} } }))
        timers.push(setTimeout(() => send(delta(0, 'still-progressing')), 120))
      }
      if (kind === 'server' || kind === 'codex-server' || kind === 'codex-server-fallback') send(event('content_block_start', { type: 'content_block_start', index: 2, content_block: { type: 'server_tool_use', id: 'server-tool', name: 'web_search', input: {} } }))
      if (kind === 'slow') {
        timers.push(setTimeout(() => send(delta(0, 'hello')), 120))
        timers.push(setTimeout(() => { send(delta(0, '"}') + end); try { controller.close() } catch {} }, 240))
      } else {
        // Text on another block is received frequently, but never advances tool 0.
        const textIndex = kind === 'codex-mixed' || kind === 'codex-completed' ? 3 : 1
        send(event('content_block_start', { type: 'content_block_start', index: textIndex, content_block: { type: 'text', text: '' } }))
        for (const ms of [50, 100, 150, 200, 250, 300, 350, 400, 450, 500]) timers.push(setTimeout(() => send(event('content_block_delta', { type: 'content_block_delta', index: textIndex, delta: { type: 'text_delta', text: '.' } })), ms))
        if (kind === 'cancel' || kind === 'codex-cancel') timers.push(setTimeout(() => abort.abort(), 100))
        if (kind === 'change') timers.push(setTimeout(() => { process.env.CLAUDE_STREAM_TOOL_INPUT_MAX_DURATION_MS = '1000' }, 100))
        timers.push(setTimeout(() => { try { controller.close() } catch {} }, 800))
      }
    } }), { headers: { 'content-type': 'text/event-stream', ...(kind.startsWith('codex-') || kind === 'spoof-recover' ? { 'x-cc-haha-openai-codex-stream': '1' } : {}) } })
  } })
  try {
    globals.MACRO = { BUILD_TIME: '' }; process.env.NODE_ENV = 'production'; process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${server.port}`; process.env.ANTHROPIC_API_KEY = 'fixture-key'; delete process.env.ANTHROPIC_AUTH_TOKEN
    process.env.ANTHROPIC_MODEL = 'deepseek-v4-flash'; process.env.CLAUDE_ENABLE_STREAM_WATCHDOG = '1'
    process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS = '60'; process.env.CLAUDE_STREAM_FIRST_TOKEN_TIMEOUT_MS = '1000'
    process.env.CLAUDE_STREAM_TOOL_INPUT_MAX_DURATION_MS = '350'; process.env.CLAUDE_STREAM_MAX_DURATION_MS = '3000'
    if (kind === 'zero') process.env.CLAUDE_STREAM_TOOL_INPUT_MAX_DURATION_MS = '0'
    if (kind === 'invalid') process.env.CLAUDE_STREAM_TOOL_INPUT_MAX_DURATION_MS = 'invalid'
    process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK = kind.endsWith('-fallback') ? '0' : '1'; process.env.CLAUDE_STREAM_TRANSIENT_RETRY_MAX = kind !== 'codex-disabled' && (kind.startsWith('codex-') || kind === 'generic-stall' || kind === 'spoof-recover') ? '3' : '0'
    if (kind.startsWith('codex-')) {
      globalThis.fetch = (async (...args: Parameters<typeof fetch>) => markOpenAICodexStreamResponse(await originalFetch(...args))) as typeof fetch
    }
    enableConfigs()
    const seen = []
    const executor = new StreamingToolExecutor([tool], async (_tool, input) => ({ behavior: 'allow', updatedInput: input }), context)
    try {
      for await (const msg of queryModelWithStreaming({ messages: [createUserMessage({ content: 'fixture' })], systemPrompt: asSystemPrompt([]), thinkingConfig: { type: 'disabled' }, tools: [], signal: abort.signal, options: { model: 'deepseek-v4-flash', querySource: 'insights', agents: [], isNonInteractiveSession: true, hasAppendSystemPrompt: false, mcpTools: [], getToolPermissionContext: async () => getEmptyToolPermissionContext() } })) {
        seen.push(msg)
        if (msg.type === 'assistant') for (const block of msg.message.content) if (block.type === 'tool_use') executor.addTool(block, msg)
      }
    } catch (error) {
      if (!abort.signal.aborted) throw error
    }
    for await (const _ of executor.getRemainingResults()) { /* wait for actual execution */ }
    const exists = await Bun.file(target).exists()
    return { seen, requests, executions, exists, content: exists ? await readFile(target, 'utf8') : null, cancelled: abort.signal.aborted }
  } finally {
    for (const timer of timers) clearTimeout(timer)
    for (const key of keys) { if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key] }
    if (oldMacro === undefined) delete globals.MACRO; else globals.MACRO = oldMacro
    globalThis.fetch = originalFetch
    server.stop(true); await rm(root, { recursive: true, force: true })
  }
}

if (IS_SDK_FIXTURE_CHILD) test('a progressing long tool input is not killed by the shorter idle budget', async () => {
  const result = await runFixture('slow')
  expect(result.requests).toBe(1)
  expect(result.seen.some(m => m.type === 'assistant' && m.message.content.some(c => c.type === 'tool_use'))).toBe(true)
  expect(result.executions).toBe(1)
}, 15_000)

if (IS_SDK_FIXTURE_CHILD) test('other stream activity cannot hide a stalled tool input or trigger an automatic replay', async () => {
  const result = await runFixture('stall')
  expect(result.requests).toBe(1)
  expect(result.executions).toBe(0)
  expect(result.exists).toBe(false)
  expect(result.seen.some(m => m.type === 'assistant' && m.message.content.some(c => c.type === 'tool_use'))).toBe(false)
  expect(JSON.stringify(result.seen)).toContain('Tool input generation exceeded')
}, 15_000)

if (IS_SDK_FIXTURE_CHILD) test('a server-side tool start followed by a stalled local tool never replays or executes locally', async () => {
  const result = await runFixture('server')
  expect(result.requests).toBe(1)
  expect(result.executions).toBe(0)
  expect(result.exists).toBe(false)
  expect(JSON.stringify(result.seen)).toContain('Tool input generation exceeded')
}, 15_000)

if (IS_SDK_FIXTURE_CHILD) test('user cancellation does not retry a pending tool input', async () => {
  const result = await runFixture('cancel')
  expect(result.cancelled).toBe(true)
  expect(result.requests).toBe(1)
  expect(result.executions).toBe(0)
  expect(JSON.stringify(result.seen)).not.toContain('Tool input generation exceeded')
}, 15_000)

if (IS_SDK_FIXTURE_CHILD) test('changing the environment mid-stream does not alter the active timer', async () => {
  const result = await runFixture('change')
  expect(result.requests).toBe(1)
  expect(JSON.stringify(result.seen)).toContain('Tool input generation exceeded')
}, 15_000)

if (IS_SDK_FIXTURE_CHILD) test.each(['zero', 'invalid'] as const)('%s tool budget leaves the ordinary idle watchdog active', async kind => {
  const result = await runFixture(kind)
  expect(result.requests).toBe(1)
  expect(result.executions).toBe(0)
  expect(JSON.stringify(result.seen)).toMatch(/idle timeout|stream stalled/i)
}, 15_000)

if (IS_SDK_FIXTURE_CHILD) test('a progressing Codex tool stall retries once and executes only the recovered tool', async () => {
  const result = await runFixture('codex-recover')
  expect(result.requests).toBe(2)
  expect(result.executions).toBe(1)
  expect(result.exists).toBe(true)
  expect(result.content).toBe('recovered')
  expect(result.seen.filter(message => message.type === 'system' && message.subtype === 'streaming_fallback' && message.cause === 'stream_retry')).toHaveLength(1)
}, 15_000)

if (IS_SDK_FIXTURE_CHILD) test('an ordinary provider response cannot opt into Codex retries with a header', async () => {
  const result = await runFixture('spoof-recover')
  expect(result.requests).toBe(1)
  expect(result.executions).toBe(0)
  expect(result.exists).toBe(false)
}, 15_000)

if (IS_SDK_FIXTURE_CHILD) test('a valid but unfinished Codex tool is discarded before recovery', async () => {
  const result = await runFixture('codex-valid-recover')
  expect(result.requests).toBe(2)
  expect(result.executions).toBe(1)
  expect(result.content).toBe('recovered')
}, 15_000)

if (IS_SDK_FIXTURE_CHILD) test('repeated Codex tool stalls stop after one retry without executing', async () => {
  const result = await runFixture('codex-stall')
  expect(result.requests).toBe(2)
  expect(result.executions).toBe(0)
  expect(result.exists).toBe(false)
  expect(result.seen.filter(message => message.type === 'system' && message.subtype === 'streaming_fallback' && message.cause === 'stream_retry')).toHaveLength(1)
  expect(JSON.stringify(result.seen)).toContain('Tool input generation exceeded')
}, 15_000)

if (IS_SDK_FIXTURE_CHILD) test.each(['generic-stall', 'codex-empty', 'codex-server', 'codex-mixed', 'codex-completed', 'codex-disabled', 'codex-empty-fallback', 'codex-server-fallback'] as const)('%s must not retry a stalled call', async kind => {
  const result = await runFixture(kind)
  expect(result.requests).toBe(1)
  expect(result.executions).toBe(0)
  expect(result.exists).toBe(false)
  expect(JSON.stringify(result.seen)).toContain('Tool input generation exceeded')
}, 15_000)

if (IS_SDK_FIXTURE_CHILD) test('exhausted Codex retry cannot fall back to another request', async () => {
  const result = await runFixture('codex-stall-fallback')
  expect(result.requests).toBe(2)
  expect(result.executions).toBe(0)
  expect(result.exists).toBe(false)
  expect(JSON.stringify(result.seen)).toContain('Tool input generation exceeded')
}, 15_000)

if (IS_SDK_FIXTURE_CHILD) test('Codex cancellation never triggers a stalled-input retry', async () => {
  const result = await runFixture('codex-cancel')
  expect(result.cancelled).toBe(true)
  expect(result.requests).toBe(1)
  expect(result.executions).toBe(0)
  expect(result.exists).toBe(false)
}, 15_000)

registerIsolatedSdkFixture(import.meta.url, 21)
