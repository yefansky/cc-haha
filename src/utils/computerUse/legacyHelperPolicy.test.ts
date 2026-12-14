import { expect, test } from 'bun:test'
import { legacyHelperTimeout } from './legacyHelperPolicy.js'
test('legacy legal long holds retain release margin without waiting or pressing keys', () => {
  for (const durationMs of [0, 95_000, 100_000]) {
    const deadline = legacyHelperTimeout('hold_key', { keyNames: ['shift'], durationMs })
    let elapsed = 0
    elapsed += durationMs
    expect(elapsed < deadline).toBe(true)
    expect(deadline).toBeLessThanOrEqual(110_000)
  }
  for (const durationMs of [-1, 100001, Infinity, NaN, '95000', undefined]) {
    expect(() => legacyHelperTimeout('hold_key', { keyNames: ['shift'], durationMs })).toThrow()
  }
  expect(legacyHelperTimeout('screenshot', { durationMs: Infinity })).toBe(90_000)
})

test('input batch deadline includes all explicit waits in the sequence', () => {
  expect(legacyHelperTimeout('input_batch', { actions: [
    { command: 'click', payload: { x: 1, y: 2 } },
    { command: 'wait', payload: { durationMs: 100_000 } },
    { command: 'wait', payload: { durationMs: 95_000 } },
  ] })).toBe(205_000)
  expect(legacyHelperTimeout('input_batch', { actions: [{ command: 'type', payload: { text: 'hello' } }] })).toBe(90_000)
})
