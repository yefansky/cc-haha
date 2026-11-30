import { expect, test } from 'bun:test'
import { handleProxyRequest } from '../proxy/handler.js'
import { providerRuntimeSnapshots } from '../proxy/runtimeSnapshots.js'
import { openaiResponsesStreamToAnthropic } from '../proxy/streaming/openaiResponsesStreamToAnthropic.js'
import type { ApiFormat } from '../types/provider.js'

const opts = { networkSettings: { aiRequestTimeoutMs: 1000, proxy: { mode: 'direct' as const, url: '' } }, traceCapture: false }

test.each((['anthropic', 'openai_chat', 'openai_responses'] as ApiFormat[]).flatMap(format => [403, 429, 503].flatMap(status => [true, false].map(stream => ({ format, status, stream })))))(
  '$format HTTP $status stream=$stream preserves safe upstream retry instructions', async ({ format, status, stream }) => {
    const scope = providerRuntimeSnapshots.create({
      id: 'test', presetId: 'custom', name: 'test', apiKey: 'fake-key', apiFormat: format,
      runtimeKind: 'anthropic_compatible', baseUrl: 'https://example.invalid',
      models: { main: 'test', haiku: 'test', sonnet: 'test', opus: 'test' },
      modelCatalog: [{ id: 'test', capabilities: [], transport: { apiFormat: format, endpoint: 'https://example.invalid/messages' } }],
    })
    const original = globalThis.fetch
    globalThis.fetch = (async () => new Response('{"error":{"code":"busy"}}', {
      status, headers: { 'content-type': 'application/json', 'retry-after': '17', 'x-should-retry': 'false', 'x-private-header': 'not-forwarded' },
    })) as typeof fetch
    try {
      const url = new URL(`http://localhost/proxy/scopes/${scope}/v1/messages`)
      const req = new Request(url, { method: 'POST', body: JSON.stringify({ model: 'test', max_tokens: 1, stream, messages: [] }) })
      const response = await handleProxyRequest(req, url, opts)
      expect(response.status).toBe(status)
      expect(response.headers.get('retry-after')).toBe('17')
      expect(response.headers.get('x-should-retry')).toBe('false')
      expect(response.headers.has('x-private-header')).toBe(false)
      await response.text()
    } finally { globalThis.fetch = original; providerRuntimeSnapshots.release(scope) }
  },
)

test('strict Responses rejects malformed events even if a later event claims success', async () => {
  const text = 'event: response.created\ndata: {"response":{"id":"id"}}\n\n'
    + 'event: response.output_text.delta\ndata: {bad-json}\n\n'
    + 'event: response.completed\ndata: {"response":{"status":"completed"}}\n\n'
  const input = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close() } })
  const result = await new Response(openaiResponsesStreamToAnthropic(input, 'test', { strictStream: true })).text()
  expect(result).toContain('invalid_request_error')
  expect(result).not.toContain('event: message_stop')
})

test.each(['failed', 'cancelled', 'in_progress'])('strict Responses refuses a completed event with status %s', async (status) => {
  const payload = `event: response.completed\ndata: ${JSON.stringify({ response: { status } })}\n\n`
  const input = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(payload)); c.close() } })
  const text = await new Response(openaiResponsesStreamToAnthropic(input, 'test', { strictStream: true })).text()
  expect(text).toContain('invalid_request_error')
  expect(text).not.toContain('event: message_stop')
})

test('strict Responses tolerates plain-text ping heartbeats', async () => {
  const payload = 'event: ping\ndata: keep-alive\n\n' + 'event: response.completed\ndata: {"response":{"status":"completed"}}\n\n'
  const input = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(payload)); c.close() } })
  const text = await new Response(openaiResponsesStreamToAnthropic(input, 'test', { strictStream: true })).text()
  expect(text).toContain('event: message_stop')
  expect(text).not.toContain('invalid_request_error')
})

test.each([403, 429, 503])('HTTP %s with x-should-retry=false does not replay a request', async (status) => {
  const { APIError } = await import('@anthropic-ai/sdk')
  const { withRetry, CannotRetryError } = await import('../../services/api/withRetry.js')
  const previousUserType = process.env.USER_TYPE
  const previousRemote = process.env.CLAUDE_CODE_REMOTE
  process.env.USER_TYPE = 'external'
  delete process.env.CLAUDE_CODE_REMOTE
  let attempts = 0
  try {
    const error = new APIError(status, { type: 'error', error: { type: 'api_error', message: 'synthetic failure' } }, 'synthetic failure', new Headers({ 'x-should-retry': 'false' }))
    const retries = withRetry(async () => ({} as never), async () => { attempts++; throw error }, {
      model: 'synthetic', thinkingConfig: { type: 'disabled' }, maxRetries: 2,
    })
    let caught: unknown
    try { for await (const _event of retries) { /* consume */ } } catch (e) { caught = e }
    expect(caught).toBeInstanceOf(CannotRetryError)
    expect(attempts).toBe(1)
  } finally {
    if (previousUserType === undefined) delete process.env.USER_TYPE; else process.env.USER_TYPE = previousUserType
    if (previousRemote === undefined) delete process.env.CLAUDE_CODE_REMOTE; else process.env.CLAUDE_CODE_REMOTE = previousRemote
  }
})

test('retry delay accepts both delta seconds and HTTP-date without accepting negative values', async () => {
  const { getRetryDelay } = await import('../../services/api/withRetry.js')
  expect(getRetryDelay(1, '17')).toBe(17000)
  expect(getRetryDelay(1, '0')).toBe(0)
  const date = new Date(Date.now() + 20_000).toUTCString()
  expect(getRetryDelay(1, date)).toBeGreaterThan(18_000)
  expect(getRetryDelay(1, date)).toBeLessThanOrEqual(20_000)
  expect(getRetryDelay(1, new Date(Date.now() - 20_000).toUTCString())).toBe(0)
  expect(getRetryDelay(1, '-2', 100)).toBeGreaterThanOrEqual(100)
  expect(getRetryDelay(1, '999999999999999999999999999', 100)).toBeGreaterThanOrEqual(100)
  expect(getRetryDelay(1, 'not-a-date', 100)).toBeGreaterThanOrEqual(100)
})
