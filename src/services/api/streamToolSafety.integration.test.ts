import { IS_SDK_FIXTURE_CHILD, registerIsolatedSdkFixture } from './isolatedSdkFixture.js'
import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getEmptyToolPermissionContext } from '../../Tool.js'
import { enableConfigs } from '../../utils/config.js'
import { createUserMessage } from '../../utils/messages.js'
import { asSystemPrompt } from '../../utils/systemPromptType.js'
import { queryModelWithStreaming } from './claude.js'

const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`
const start = () => event('message_start', { type: 'message_start', message: { id: 'msg_test', type: 'message', role: 'assistant', model: 'test-model', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } })
const tool = () => [
  event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool_1', name: 'Counter', input: {} } }),
  event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } }),
  event('content_block_stop', { type: 'content_block_stop', index: 0 }),
].join('')
const end = (reason: string) => event('message_delta', { type: 'message_delta', delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 1 } }) + event('message_stop', { type: 'message_stop' })
const serverTool = () => [
  event('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'server_tool_use', id: 'server_1', name: 'web_search', input: {} } }),
  event('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{}' } }),
  event('content_block_stop', { type: 'content_block_stop', index: 1 }),
].join('')

async function probe(body: string) {
  let requests = 0
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { requests++; return new Response(body, { headers: { 'content-type': 'text/event-stream' } }) } })
  const dir = await mkdtemp(join(tmpdir(), 'stream-tool-safety-'))
  const keys = ['NODE_ENV', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'] as const
  const old = Object.fromEntries(keys.map(k => [k, process.env[k]]))
  const globals = globalThis as typeof globalThis & { MACRO?: { BUILD_TIME: string } }
  const oldMacro = globals.MACRO
  let localExecutions = 0
  const blocks: string[] = []
  try {
    globals.MACRO = { BUILD_TIME: '' }
    process.env.NODE_ENV = 'production'; process.env.CLAUDE_CONFIG_DIR = dir
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${server.port}`
    process.env.ANTHROPIC_API_KEY = 'loopback-test-key'
    delete process.env.ANTHROPIC_AUTH_TOKEN; delete process.env.CLAUDE_CODE_USE_BEDROCK; delete process.env.CLAUDE_CODE_USE_VERTEX; delete process.env.CLAUDE_CODE_USE_FOUNDRY
    enableConfigs()
    for await (const message of queryModelWithStreaming({
      messages: [createUserMessage({ content: 'test' })], systemPrompt: asSystemPrompt([]), thinkingConfig: { type: 'disabled' }, tools: [], signal: new AbortController().signal,
      options: { model: 'test-model', querySource: 'insights', agents: [], isNonInteractiveSession: true, hasAppendSystemPrompt: false, mcpTools: [], getToolPermissionContext: async () => getEmptyToolPermissionContext() },
    })) {
      if (message.type !== 'assistant') continue
      for (const block of message.message.content) {
        blocks.push(block.type)
        // Simulate the downstream dispatcher: count only an emitted executable
        // assistant tool block, not the raw progress stream event.
        if (block.type === 'tool_use') localExecutions++
      }
    }
    return { requests, localExecutions, blocks }
  } finally {
    for (const k of keys) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k] }
    if (oldMacro === undefined) delete globals.MACRO; else globals.MACRO = oldMacro
    server.stop(true); await rm(dir, { recursive: true, force: true })
  }
}

if (IS_SDK_FIXTURE_CHILD) test('SSE error after a completed local tool never releases it', async () => {
  const result = await probe(start() + tool() + event('error', { type: 'error', error: { type: 'api_error', message: 'upstream failed' } }))
  expect(result.localExecutions).toBe(0)
  expect(result.requests).toBe(1)
}, 15_000)

if (IS_SDK_FIXTURE_CHILD) test('server side effect followed by incomplete local call is not retried or executed', async () => {
  const result = await probe(start() + tool() + serverTool())
  expect(result.localExecutions).toBe(0)
  expect(result.requests).toBe(1)
  expect(result.blocks).toContain('server_tool_use')
}, 15_000)

if (IS_SDK_FIXTURE_CHILD) test('a normal tool-use stop releases exactly one call', async () => {
  const result = await probe(start() + tool() + end('tool_use'))
  expect(result.localExecutions).toBe(1)
  expect(result.requests).toBe(1)
}, 15_000)

if (IS_SDK_FIXTURE_CHILD) test('message_stop without a reason does not release a local tool', async () => {
  const result = await probe(start() + tool() + event('message_stop', { type: 'message_stop' }))
  expect(result.localExecutions).toBe(0)
  expect(result.requests).toBe(1)
}, 15_000)

if (IS_SDK_FIXTURE_CHILD) test('end_turn with a local tool does not release it', async () => {
  const result = await probe(start() + tool() + end('end_turn'))
  expect(result.localExecutions).toBe(0)
  expect(result.requests).toBe(1)
}, 15_000)

if (IS_SDK_FIXTURE_CHILD) test('a completed local tool followed by bare EOF is not retried or executed', async () => {
  const result = await probe(start() + tool())
  expect(result.localExecutions).toBe(0)
  expect(result.requests).toBe(1)
}, 15_000)

if (IS_SDK_FIXTURE_CHILD) test('a refusal never releases a pending local tool', async () => {
  const result = await probe(start() + tool() + end('refusal'))
  expect(result.localExecutions).toBe(0)
  expect(result.requests).toBe(1)
}, 15_000)

if (IS_SDK_FIXTURE_CHILD) test.each(['max_tokens', 'model_context_window_exceeded'])('output limit %s does not release a local tool', async reason => {
  const result = await probe(start() + tool() + end(reason))
  expect(result.localExecutions).toBe(0)
  expect(result.requests).toBe(1)
}, 15_000)

registerIsolatedSdkFixture(import.meta.url, 9)
