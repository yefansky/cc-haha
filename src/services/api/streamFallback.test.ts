import { describe, expect, test } from 'bun:test'
import { shouldRetryInterruptedStream, shouldTriggerNonStreamingFallbackForEmptyStream } from './streamFallback.js'

describe('stream fallback policy', () => {
  test('falls back when a stream never produced message_start', () => {
    expect(
      shouldTriggerNonStreamingFallbackForEmptyStream({
        hasMessageStart: false,
        assistantMessageCount: 0,
        stopReason: null,
      }),
    ).toBe(true)
  })

  test('falls back when a stream starts but produces no terminal reason or content', () => {
    expect(
      shouldTriggerNonStreamingFallbackForEmptyStream({
        hasMessageStart: true,
        assistantMessageCount: 0,
        stopReason: null,
      }),
    ).toBe(true)
  })

  test('falls back when a stream reports tool_use without any tool block', () => {
    expect(
      shouldTriggerNonStreamingFallbackForEmptyStream({
        hasMessageStart: true,
        assistantMessageCount: 0,
        stopReason: 'tool_use',
      }),
    ).toBe(true)
  })

  test('keeps legitimate empty end_turn responses', () => {
    expect(
      shouldTriggerNonStreamingFallbackForEmptyStream({
        hasMessageStart: true,
        assistantMessageCount: 0,
        stopReason: 'end_turn',
      }),
    ).toBe(false)
  })

  test('does not fall back after yielding an assistant message', () => {
    expect(
      shouldTriggerNonStreamingFallbackForEmptyStream({
        hasMessageStart: true,
        assistantMessageCount: 1,
        stopReason: 'tool_use',
      }),
    ).toBe(false)
  })
})


describe('interrupted stream recovery', () => {
  const safe = {
    hasMessageStart: true, stopReason: null, messageStopReceived: false,
    serverToolUseStarted: false, localToolUseCompleted: false,
    crossedSideEffectBoundary: false, signalAborted: false,
  }
  test('retries a started incomplete response before side effects', () => {
    expect(shouldRetryInterruptedStream(safe)).toBe(true)
  })
  test.each([
    { hasMessageStart: false },
    { stopReason: 'end_turn' },
    { messageStopReceived: true },
    { serverToolUseStarted: true },
    { localToolUseCompleted: true },
    { crossedSideEffectBoundary: true },
    { signalAborted: true },
  ])('never replays when recovery is unsafe or completion is valid: %o', (condition) => {
    expect(shouldRetryInterruptedStream({ ...safe, ...condition })).toBe(false)
  })
})
