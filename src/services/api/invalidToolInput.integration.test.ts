import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { z } from 'zod/v4'
import { getEmptyToolPermissionContext, type Tool, type ToolUseContext } from '../../Tool.js'
import { enableConfigs } from '../../utils/config.js'
import { asSystemPrompt } from '../../utils/systemPromptType.js'
import { createUserMessage } from '../../utils/messages.js'
import { StreamingToolExecutor } from '../tools/StreamingToolExecutor.js'
import { runTools } from '../tools/toolOrchestration.js'
import { queryModelWithStreaming } from './claude.js'

function event(type: string, data: object) { return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n` }
function response(reason: string, json: string) {
  return [
    event('message_start', { type: 'message_start', message: { id: 'test', type: 'message', role: 'assistant', model: 'deepseek-v4-flash', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }),
    event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'fixture-tool', name: 'FixtureWrite', input: {} } }),
    event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: json } }),
    event('content_block_stop', { type: 'content_block_stop', index: 0 }),
    ...(reason === 'server_eof' ? [
      event('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'server_tool_use', id: 'server_1', name: 'web_search', input: {} } }),
      event('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{}' } }),
      event('content_block_stop', { type: 'content_block_stop', index: 1 }),
    ] : []),
    ...(reason === 'api_error' ? [event('error', { type: 'error', error: { type: 'api_error', message: 'fixture failed' } })] : []),
    ...(['server_eof', 'api_error', 'no_reason'].includes(reason) ? [] : [
      event('message_delta', { type: 'message_delta', delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 42 } }),
    ]),
    ...(['server_eof', 'api_error'].includes(reason) ? [] : [event('message_stop', { type: 'message_stop' })]),
  ].join('')
}

if (process.env.CC_HAHA_INVALID_INPUT_CHILD === '1') test.each([
  ['tool_use', '{"value":"secret-DO-NOT-ECHO', 0],
  ['tool_use', 'null', 0],
  ['tool_use', '[]', 0],
  ['tool_use', '42', 0],
  ['tool_use', '{}', 1],
  ['tool_use', '{"__unparsedToolInput":{"raw":"x","len":1}}', 1],
])('tool execution boundary %s / %s', async (reason, input, expected) => {
  const root = await mkdtemp(join(tmpdir(), 'stream-boundary-'))
  const target = join(root, 'evidence.txt')
  const keys = ['NODE_ENV', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'] as const
  const old = Object.fromEntries(keys.map(k => [k, process.env[k]]))
  const globals = globalThis as typeof globalThis & { MACRO?: { BUILD_TIME: string } }
  const oldMacro = globals.MACRO
  let requests = 0
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { requests++; return new Response(response(reason, input), { headers: { 'content-type': 'text/event-stream' } }) } })
  let calls = 0
  let permissions = 0
  let schemaChecks = 0
  const schema = z.object({}).passthrough()
  const originalParse = schema.safeParse.bind(schema)
  schema.safeParse = ((...args: Parameters<typeof schema.safeParse>) => { schemaChecks++; return originalParse(...args) }) as typeof schema.safeParse
  const tool = {
    name: 'FixtureWrite', inputSchema: schema,
    maxResultSizeChars: 10000, isReadOnly: () => false, isConcurrencySafe: () => false,
    userFacingName: () => 'FixtureWrite', isEnabled: () => true,
    async call(input: Record<string, unknown>) { calls++; await writeFile(target, JSON.stringify(input)); return { data: { value: 'executed' } } },
    mapToolResultToToolResultBlockParam(data: { value: string }, id: string) { return { type: 'tool_result', tool_use_id: id, content: data.value } },
  } as unknown as Tool
  const context = {
    abortController: new AbortController(), messages: [],
    options: { tools: [tool], mcpClients: [], isNonInteractiveSession: true },
    getAppState: () => ({ toolPermissionContext: getEmptyToolPermissionContext(), hooks: {}, sessionHooks: new Map(), tasks: {} }),
    setAppState: () => {}, setToolJSX: () => {}, setInProgressToolUseIDs: () => {},
  } as unknown as ToolUseContext
  try {
    globals.MACRO = { BUILD_TIME: '' }
    process.env.NODE_ENV = 'production'; process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${server.port}`; process.env.ANTHROPIC_API_KEY = 'fixture-key'
    delete process.env.ANTHROPIC_AUTH_TOKEN; process.env.ANTHROPIC_MODEL = 'deepseek-v4-flash'
    delete process.env.CLAUDE_CODE_USE_BEDROCK; delete process.env.CLAUDE_CODE_USE_VERTEX; delete process.env.CLAUDE_CODE_USE_FOUNDRY
    await mkdir(join(root, 'config'), { recursive: true }); enableConfigs()
    const executor = new StreamingToolExecutor([tool], async (_tool, input) => { permissions++; return { behavior: 'allow', updatedInput: input } }, context)
    const seen = []
    for await (const msg of queryModelWithStreaming({
      messages: [createUserMessage({ content: 'fixture' })], systemPrompt: asSystemPrompt([]),
      thinkingConfig: { type: 'disabled' }, tools: [], signal: context.abortController.signal,
      options: { model: 'deepseek-v4-flash', querySource: 'insights', agents: [], isNonInteractiveSession: true, hasAppendSystemPrompt: false, mcpTools: [], getToolPermissionContext: async () => getEmptyToolPermissionContext() },
    })) {
      seen.push(msg)
      if (msg.type === 'assistant') for (const block of msg.message.content) if (block.type === 'tool_use') executor.addTool(block, msg)
    }
    if (input.includes('secret-DO-NOT-ECHO')) {
      // Existing SDK progress events expose raw partial input to the current
      // session. The new terminal error must not repeat that raw content.
      expect(JSON.stringify(seen.filter(m => m.type === 'stream_event'))).toContain('secret-DO-NOT-ECHO')
      expect(JSON.stringify(seen.filter(m => m.type === 'assistant'))).not.toContain('secret-DO-NOT-ECHO')
    }
    const results = []; for await (const update of executor.getRemainingResults()) results.push(update.message); if (!expected) { expect(JSON.stringify(results)).toContain('tool_result'); expect(JSON.stringify(results)).toContain('fixture-tool'); expect(JSON.stringify(results)).toContain('is_error'); expect(JSON.stringify(results)).not.toContain('secret-DO-NOT-ECHO') }
    expect(calls).toBe(expected)
    if (!expected) { expect(schemaChecks).toBe(0); expect(permissions).toBe(0) }
    if (!expected) {
      const assistants = seen.filter(m => m.type === 'assistant' && m.message.content.some(c => c.type === 'tool_use'))
      const blocks = assistants.flatMap(m => m.type === 'assistant' ? m.message.content.filter(c => c.type === 'tool_use') : [])
      const serialResults = []
      for await (const update of runTools(blocks, assistants, async (_tool, input) => { permissions++; return { behavior: 'allow', updatedInput: input } }, context)) serialResults.push(update.message)
      expect(JSON.stringify(serialResults)).toContain('is_error')
      expect(calls).toBe(0)
      expect(schemaChecks).toBe(0)
      expect(permissions).toBe(0)
    }
    expect(requests).toBe(1)
    if (expected) expect(await Bun.file(target).exists()).toBe(true)
    else expect(await Bun.file(target).exists()).toBe(false)
    if (reason === 'max_tokens' || reason === 'model_context_window_exceeded') expect(seen.some(m => m.type === 'assistant' && m.error === 'max_output_tokens' && m.apiError === undefined)).toBe(true)
    if (reason === 'server_eof') expect(seen.some(m => m.type === 'assistant' && m.message.content.some(block => block.type === 'server_tool_use'))).toBe(true)
  } finally {
    for (const key of keys) { if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key] }
    if (oldMacro === undefined) delete globals.MACRO; else globals.MACRO = oldMacro
    server.stop(true); await rm(root, { recursive: true, force: true })
  }
}, 20_000)

if (process.env.CC_HAHA_INVALID_INPUT_CHILD !== '1') test('invalid input executor scenarios in an isolated runtime', async () => {
  const root = await mkdtemp(join(tmpdir(), 'invalid-input-child-'))
  const child = Bun.spawn([process.execPath, '--no-env-file', 'test', fileURLToPath(import.meta.url)], {
    cwd: root,
    env: createSandboxedTestEnvironment(root, { CC_HAHA_INVALID_INPUT_CHILD: '1', NODE_ENV: 'production', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_MAX_RETRIES: '0' }),
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
  })
  const timer = setTimeout(() => child.kill(), 30000)
  try {
    const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    expect(exit, stdout + stderr).toBe(0)
    expect(stdout + stderr).toContain('6 pass')
  } finally {
    clearTimeout(timer); child.kill(); await child.exited
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
}, 40000)
