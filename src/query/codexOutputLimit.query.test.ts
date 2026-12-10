import { IS_SDK_FIXTURE_CHILD, registerIsolatedSdkFixture } from '../services/api/isolatedSdkFixture.js'
import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { ToolUseContext } from '../Tool.js'
import { query } from '../query.js'
import { queryModelWithStreaming } from '../services/api/claude.js'
import { OPENAI_CODEX_API_ENDPOINT } from '../services/openaiAuth/client.js'
import { clearOpenAIOAuthTokenCache } from '../services/openaiAuth/storage.js'
import { getDefaultAppState } from '../state/AppStateStore.js'
import { createUserMessage } from '../utils/messages.js'
import { asSystemPrompt } from '../utils/systemPromptType.js'
import { enableConfigs } from '../utils/config.js'
import { setCwdState, setOriginalCwd, setProjectRoot } from '../bootstrap/state.js'

const sse = (type: string, fields: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`

async function runFixture(hasServerAction: boolean) {
  const root = await mkdtemp(join(tmpdir(), 'codex-output-limit-'))
  const keys = ['NODE_ENV', 'CLAUDE_CONFIG_DIR', 'OPENAI_CODEX_OAUTH_FILE', 'CC_HAHA_OPENAI_OAUTH_PROVIDER', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK', 'CLAUDE_STREAM_TRANSIENT_RETRY_MAX'] as const
  const old = Object.fromEntries(keys.map(k => [k, process.env[k]]))
  const globals = globalThis as typeof globalThis & { MACRO?: { BUILD_TIME: string } }
  const oldMacro = globals.MACRO
  const oldFetch = globalThis.fetch
  const oldCwd = process.cwd()
  let requests = 0
  let unexpected = 0
  const bodies: unknown[] = []
  try {
    globals.MACRO = { BUILD_TIME: '' }
    process.env.NODE_ENV = 'production'
    process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
    process.env.OPENAI_CODEX_OAUTH_FILE = join(root, 'oauth.json')
    await writeFile(process.env.OPENAI_CODEX_OAUTH_FILE, JSON.stringify({ accessToken: 'fixture', refreshToken: 'fixture', expiresAt: Date.now() + 3600000 }))
    process.env.CC_HAHA_OPENAI_OAUTH_PROVIDER = '1'
    delete process.env.ANTHROPIC_API_KEY
    delete process.env.ANTHROPIC_AUTH_TOKEN
    process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK = '1'
    process.env.CLAUDE_STREAM_TRANSIENT_RETRY_MAX = '0'
    clearOpenAIOAuthTokenCache()
    setCwdState(root); setOriginalCwd(root); setProjectRoot(root); process.chdir(root)
    globalThis.fetch = (async () => { unexpected++; throw new Error('unexpected network') }) as typeof fetch
    enableConfigs()
    const fakeFetch: typeof fetch = async (input, init) => {
      if (String(input) !== OPENAI_CODEX_API_ENDPOINT) throw new Error('unexpected endpoint')
      requests++
      bodies.push(JSON.parse(String(init?.body)))
      let wire = sse('response.created', { response: { id: 'fixture', model: 'gpt-5.5', status: 'in_progress' } })
      if (requests === 1) {
        if (hasServerAction) wire += sse('response.output_item.added', { item: { type: 'web_search_call', id: 'search', status: 'in_progress' } })
        wire += sse('response.incomplete', { response: { id: 'fixture', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage: { input_tokens: 1, output_tokens: 1 } } })
      } else {
        wire += sse('response.content_part.added', { output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } })
          + sse('response.output_text.delta', { output_index: 0, content_index: 0, delta: 'recovered' })
          + sse('response.output_text.done', { output_index: 0, content_index: 0 })
          + sse('response.completed', { response: { id: 'fixture', model: 'gpt-5.5', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1 } } })
      }
      return new Response(wire, { headers: { 'content-type': 'text/event-stream' } })
    }
    let state = getDefaultAppState()
    const context = {
      options: { commands: [], debug: false, mainLoopModel: 'gpt-5.5', tools: [], verbose: false, thinkingConfig: { type: 'disabled' }, mcpClients: [], mcpResources: {}, isNonInteractiveSession: true, agentDefinitions: { activeAgents: [], allAgents: [] } },
      abortController: new AbortController(), readFileState: new Map(), getAppState: () => state, setAppState: (update: (value: typeof state) => typeof state) => { state = update(state) },
      setInProgressToolUseIDs: () => {}, setResponseLength: () => {}, updateFileHistoryState: () => {}, updateAttributionState: () => {}, messages: [],
    } as unknown as ToolUseContext
    const seen = []
    for await (const message of query({
      messages: [createUserMessage({ content: 'fixture' })], systemPrompt: asSystemPrompt([]), userContext: {}, systemContext: {},
      canUseTool: async (_tool, value) => ({ behavior: 'allow', updatedInput: value }), toolUseContext: context, querySource: 'sdk', maxTurns: 3,
      deps: { callModel: params => queryModelWithStreaming({ ...params, options: { ...params.options, fetchOverride: fakeFetch } }), microcompact: async messages => ({ messages }), autocompact: async () => ({}), uuid: randomUUID },
    })) seen.push(message)
    return { requests, unexpected, bodies, seen }
  } finally {
    globalThis.fetch = oldFetch
    clearOpenAIOAuthTokenCache()
    for (const key of keys) { if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key] }
    if (oldMacro === undefined) delete globals.MACRO; else globals.MACRO = oldMacro
    process.chdir(oldCwd)
    await rm(root, { recursive: true, force: true })
  }
}

if (IS_SDK_FIXTURE_CHILD) test('normal OAuth output limit continues without a server action', async () => {
  const result = await runFixture(false)
  expect(result.requests).toBe(2)
  expect(result.unexpected).toBe(0)
  expect(JSON.stringify(result.seen)).toContain('recovered')
  expect(JSON.stringify(result.bodies[1])).toContain('Output token limit hit')
})

if (IS_SDK_FIXTURE_CHILD) test('OAuth output limit after a server action does not automatically continue', async () => {
  const result = await runFixture(true)
  expect(result.requests).toBe(1)
  expect(result.unexpected).toBe(0)
  expect(JSON.stringify(result.seen)).toContain('check the external state')
})

registerIsolatedSdkFixture(import.meta.url, 2)
