import { expect, test } from 'bun:test'
import { createCompactProgressReporter } from './compact.js'

test('compact progress reports text, throttles and resets on a retry', () => {
  let now = 1000, length = 0
  const events: unknown[] = []
  const report = createCompactProgressReporter({
    setResponseLength: update => { length = update(length) },
    setSDKStatus: (status, detail) => events.push({ status, detail }),
  }, () => now)
  report({ type: 'message_start' } as any)
  report({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'abc' } } as any)
  now = 1500
  report({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'de' } } as any)
  expect(length).toBe(5)
  expect(events).toHaveLength(2)
  now = 2100
  report({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'f' } } as any)
  expect(events.at(-1)).toMatchObject({ detail: { compactProgress: { outputChars: 6 } } })
  report({ type: 'message_start' } as any)
  expect(length).toBe(0)
  expect(events.at(-1)).toMatchObject({ detail: { compactProgress: { outputChars: 0 } } })
})
