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

async function runFixture(settleBeforeAbort: boolean) {
  const root = await mkdtemp(join(tmpdir(), 'codex-settlement-'))
  const originalFetch = globalThis.fetch
  const globals = globalThis as typeof globalThis & { MACRO?: { BUILD_TIME: string } }
  const oldMacro = globals.MACRO
  const keys = ['NODE_ENV', 'CLAUDE_CONFIG_DIR', 'OPENAI_CODEX_OAUTH_FILE', 'CC_HAHA_OPENAI_OAUTH_PROVIDER', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_ENABLE_STREAM_WATCHDOG', 'CLAUDE_STREAM_TRANSIENT_RETRY_MAX', 'CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK'] as const
  const oldEnv = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  let resolveCancel!: () => void
  const cancelPromise = new Promise<void>(resolve => { resolveCancel = resolve })
  let cancelStarted = 0
  let cancelStartedAt = 0
  let cancelCompleted = false
  let requests = 0
  let unexpectedFetches = 0
  const abort = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const fakeFetch: typeof fetch = async input => {
    if (String(input) !== OPENAI_CODEX_API_ENDPOINT) throw new Error('unexpected target')
    requests++
    const encoder = new TextEncoder()
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(event('response.created', { response: { id: 'fixture', model: 'gpt-5.5', status: 'in_progress' } })))
        controller.enqueue(encoder.encode(event('response.failed', { response: { status: 'failed', error: { code: 'overloaded', message: 'synthetic failure' } } })))
      },
      cancel() {
        cancelStarted++
        cancelStartedAt = performance.now()
        timer = setTimeout(() => {
          if (settleBeforeAbort) resolveCancel()
          abort.abort()
        }, 100)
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
    process.env.CLAUDE_STREAM_TRANSIENT_RETRY_MAX = '3'
    process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK = '0'
    globalThis.fetch = (async () => { unexpectedFetches++; throw new Error('unexpected network') }) as typeof fetch
    enableConfigs()
    const seen = []
    try {
      for await (const msg of queryModelWithStreaming({
        messages: [createUserMessage({ content: 'fixture' })], systemPrompt: asSystemPrompt([]), thinkingConfig: { type: 'disabled' }, tools: [], signal: abort.signal,
        options: { model: 'gpt-5.5', querySource: 'insights', agents: [], isNonInteractiveSession: true, hasAppendSystemPrompt: false, mcpTools: [], getToolPermissionContext: async () => getEmptyToolPermissionContext(), fetchOverride: fakeFetch },
      })) seen.push(msg)
    } catch (error) {
      if (!abort.signal.aborted) throw error
    }
    return { cancelStarted, cancelCompleted, aborted: abort.signal.aborted, afterCancelMs: performance.now() - cancelStartedAt, requests, unexpectedFetches, fallback: seen.some(message => message.type === 'system' && message.subtype === 'streaming_fallback'), apiError: seen.some(message => message.type === 'assistant' && 'isApiErrorMessage' in message && message.isApiErrorMessage), tools: seen.some(message => message.type === 'assistant' && message.message.content.some(block => block.type === 'tool_use')) }
  } finally {
    if (timer) clearTimeout(timer)
    resolveCancel()
    globalThis.fetch = originalFetch
    for (const key of keys) { if (oldEnv[key] === undefined) delete process.env[key]; else process.env[key] = oldEnv[key] }
    if (oldMacro === undefined) delete globals.MACRO; else globals.MACRO = oldMacro
    clearOpenAIOAuthTokenCache()
    await rm(root, { recursive: true, force: true })
  }
}

if (IS_SDK_FIXTURE_CHILD) test.each([false, true])('user cancellation during settlement does not produce an API error (settle before abort: %s)', async settleBeforeAbort => {
  const result = await runFixture(settleBeforeAbort)
  expect(result.cancelStarted).toBe(1)
  expect(result.aborted).toBe(true)
  expect(result.cancelCompleted).toBe(settleBeforeAbort)
  expect(result.afterCancelMs).toBeLessThan(900)
  expect(result.requests).toBe(1)
  expect(result.unexpectedFetches).toBe(0)
  expect(result.fallback).toBe(false)
  expect(result.tools).toBe(false)
  expect(result.apiError).toBe(false)
}, 15_000)

registerIsolatedSdkFixture(import.meta.url, 2)
