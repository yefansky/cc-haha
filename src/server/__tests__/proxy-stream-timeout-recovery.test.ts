import { expect, test } from 'bun:test'
import Anthropic from '@anthropic-ai/sdk'
import { openaiChatStreamToAnthropic } from '../proxy/streaming/openaiChatStreamToAnthropic.js'
import { openaiResponsesStreamToAnthropic } from '../proxy/streaming/openaiResponsesStreamToAnthropic.js'
import { isRetryableStreamError, RetriableStreamError } from '../../services/api/withRetry.js'
import { withStreamRetry } from '../../services/api/streamRetry.js'
import type { StreamEvent } from '../../types/message.js'

const transforms = [
  { name: 'Chat', transform: openaiChatStreamToAnthropic },
  { name: 'Responses', transform: openaiResponsesStreamToAnthropic },
]

test.each(transforms)('$name timeout crosses real SDK as retryable api_error', async ({ transform }) => {
  const client = new Anthropic({ apiKey: 'synthetic-only', maxRetries: 0,
    fetch: async () => new Response(transform(new ReadableStream<Uint8Array>({
      start(controller) { controller.error(new DOMException('The operation timed out.', 'TimeoutError')) },
    }), 'synthetic', { strictStream: true }), { headers: { 'Content-Type': 'text/event-stream' } }),
  })
  let failure: unknown
  try {
    const stream = await client.messages.create({ model: 'synthetic', max_tokens: 1, stream: true, messages: [] })
    for await (const _event of stream) { /* consume the real SDK event decoder */ }
  } catch (error) { failure = error }
  expect(failure).toBeDefined()
  expect(isRetryableStreamError(failure)).toBe(true)

  // Use the production retry wrapper after its production classification seam.
  let attempts = 0
  const success: StreamEvent = { type: 'stream_event', event: { type: 'message_stop' } }
  const events = []
  for await (const event of withStreamRetry(async function* () {
    attempts++
    if (attempts === 1) {
      if (isRetryableStreamError(failure)) throw new RetriableStreamError(failure)
      throw failure
    }
    yield success
  }, 'synthetic', [])) events.push(event)
  expect(attempts).toBe(2)
  expect(events.at(-1)).toBe(success)
  expect(events.some(event => event.type === 'system' && event.subtype === 'streaming_fallback')).toBe(true)
})

test.each(transforms)('$name malformed protocol remains non-retryable invalid_request_error', async ({ transform }) => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode('data: {bad-json}\n\n')); controller.close() },
  })
  const text = await new Response(transform(body, 'synthetic', { strictStream: true })).text()
  expect(text).toContain('"type":"invalid_request_error"')
  expect(text).not.toContain('"type":"api_error"')
})

for (const { name, transform } of transforms) {
  test.each([
    { type: 'upstream_error', retryable: true },
    { type: 'permission_error', retryable: false },
    { type: 'invalid_request_error', retryable: false },
    { type: 'unknown_error', retryable: false },
  ])(`${name} classifies explicit $type stream errors`, async ({ type, retryable }) => {
    const payload = JSON.stringify({ error: { type, message: 'remote-private-sentinel' } })
    const data = `event: error\ndata: ${payload}\n\n`
    const client = new Anthropic({ apiKey: 'synthetic-only', maxRetries: 0,
      fetch: async () => new Response(transform(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode(data)); controller.close() },
      }), 'synthetic', { strictStream: true }), { headers: { 'Content-Type': 'text/event-stream' } }),
    })
    let failure: unknown
    try {
      const result = await client.messages.create({ model: 'synthetic', max_tokens: 1, stream: true, messages: [] })
      for await (const _event of result) { /* real SDK parser */ }
    } catch (error) { failure = error }
    expect(failure).toBeDefined()
    expect(isRetryableStreamError(failure)).toBe(retryable)
    expect(String(failure)).not.toContain('remote-private-sentinel')
  })
}

test('Responses cancelled event is never reclassified as a transient error', async () => {
  const data = 'event: response.cancelled\ndata: {"response":{"error":{"type":"upstream_error"}}}\n\n'
  const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode(data)); controller.close() } })
  const text = await new Response(openaiResponsesStreamToAnthropic(body, 'synthetic', { strictStream: true })).text()
  expect(text).toContain('invalid_request_error')
  expect(text).not.toContain('"type":"api_error"')
})

test.each([
  { type: 'upstream_error', expected: 'api_error' },
  { type: 'permission_error', expected: 'invalid_request_error' },
])('Responses failed event retains classification for $type', async ({ type, expected }) => {
  const data = `event: response.failed\ndata: ${JSON.stringify({ response: { error: { type, message: 'remote-private-sentinel' } } })}\n\n`
  const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode(data)); controller.close() } })
  const text = await new Response(openaiResponsesStreamToAnthropic(body, 'synthetic', { strictStream: true })).text()
  expect(text).toContain(`"type":"${expected}"`)
  expect(text).not.toContain('remote-private-sentinel')
})
