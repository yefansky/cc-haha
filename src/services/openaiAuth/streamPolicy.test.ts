import { describe, expect, test } from 'bun:test'
import {
  OPENAI_CODEX_STREAM_MARKER_HEADER,
  canRetryOpenAICodexStreamWithBufferedContent,
  markOpenAICodexStreamResponse,
  resolveOpenAICodexFirstTokenTimeoutMs,
  waitForCodexStreamSettlement,
} from './streamPolicy.js'

describe('resolveOpenAICodexFirstTokenTimeoutMs', () => {
  test('does not change third-party stream timeouts', () => {
    expect(resolveOpenAICodexFirstTokenTimeoutMs(
      new Response(null),
      120_000,
    )).toBe(120_000)
  })

  test('gives OpenAI OAuth reasoning a five-minute minimum', () => {
    const response = markOpenAICodexStreamResponse(new Response(null, {
      headers: { [OPENAI_CODEX_STREAM_MARKER_HEADER]: '1' },
    }))

    expect(resolveOpenAICodexFirstTokenTimeoutMs(response, 120_000)).toBe(300_000)
    expect(resolveOpenAICodexFirstTokenTimeoutMs(response, 600_000)).toBe(600_000)
  })

  test('supports a dedicated OpenAI OAuth override', () => {
    const response = markOpenAICodexStreamResponse(new Response(null, {
      headers: { [OPENAI_CODEX_STREAM_MARKER_HEADER]: '1' },
    }))

    expect(resolveOpenAICodexFirstTokenTimeoutMs(
      response,
      120_000,
      '180000',
    )).toBe(180_000)
  })
})

describe('waitForCodexStreamSettlement', () => {
  test('waits for late activity to be recorded before allowing a retry decision', async () => {
    let finish!: () => void
    const state = { possibleServerActivity: false, settled: new Promise<void>(resolve => { finish = resolve }) }
    const result = waitForCodexStreamSettlement(state, new AbortController().signal)
    state.possibleServerActivity = true
    finish()
    expect(await result).toBe(true)
    expect(state.possibleServerActivity).toBe(true)
  })

  test('does not wait indefinitely or continue waiting after user cancellation', async () => {
    const state = { possibleServerActivity: false, settled: new Promise<void>(() => {}) }
    expect(await waitForCodexStreamSettlement(state, new AbortController().signal, 5)).toBe(false)
    const abort = new AbortController()
    const result = waitForCodexStreamSettlement(state, abort.signal, 10_000)
    abort.abort()
    expect(await result).toBe(false)
  })
})

describe('canRetryOpenAICodexStreamWithBufferedContent', () => {
  const oauthResponse = markOpenAICodexStreamResponse(new Response(null, {
    headers: { [OPENAI_CODEX_STREAM_MARKER_HEADER]: '1' },
  }))

  test('allows buffered OAuth reasoning to retry before tool side effects', () => {
    expect(canRetryOpenAICodexStreamWithBufferedContent(oauthResponse, false)).toBe(true)
    expect(canRetryOpenAICodexStreamWithBufferedContent(oauthResponse, true)).toBe(false)
  })

  test('does not expand retries for third-party streams', () => {
    expect(canRetryOpenAICodexStreamWithBufferedContent(new Response(null), false)).toBe(false)
    expect(canRetryOpenAICodexStreamWithBufferedContent(new Response(null, { headers: { [OPENAI_CODEX_STREAM_MARKER_HEADER]: '1' } }), false)).toBe(false)
    expect(canRetryOpenAICodexStreamWithBufferedContent(oauthResponse.clone(), false)).toBe(false)
  })
})
