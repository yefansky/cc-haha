import { expect, test } from 'bun:test'
import { ToolSearchUnsupportedError, withToolSearchFallback } from './toolSearchFallback.js'

// The signal is emitted only after a separate, exact HTTP 400 validation.
// No automatic retry is safe after an attempt has already yielded anything.
const collect = async <T>(generator: AsyncGenerator<T>) => {
  const values: T[] = []
  for await (const value of generator) values.push(value)
  return values
}

test('passes through a normal attempt without creating a fallback', async () => {
  const calls: boolean[] = []
  const values = await collect(withToolSearchFallback({
    signal: new AbortController().signal, retryBudgetRemaining: 1,
    attempt: async function* (forceStandard: boolean) { calls.push(forceStandard); yield 'one'; yield 'two' },
  }))
  expect(values).toEqual(['one', 'two'])
  expect(calls).toEqual([false])
})

test('runs a single standard fallback after the verified pre-output signal', async () => {
  const calls: boolean[] = []
  const original = new Error('structured rejection')
  const values = await collect(withToolSearchFallback({
    signal: new AbortController().signal, retryBudgetRemaining: 1,
    attempt: async function* (forceStandard: boolean) {
      calls.push(forceStandard)
      if (!forceStandard) throw new ToolSearchUnsupportedError(original)
      yield 'recovered'
    },
  }))
  expect(values).toEqual(['recovered'])
  expect(calls).toEqual([false, true])
})

test('second rejection is propagated without a third attempt', async () => {
  const calls: boolean[] = []
  const finalError = new Error('second failure')
  const promise = collect(withToolSearchFallback({
    signal: new AbortController().signal, retryBudgetRemaining: 3,
    attempt: async function* (forceStandard: boolean) {
      calls.push(forceStandard)
      if (!forceStandard) throw new ToolSearchUnsupportedError(new Error('first'))
      throw finalError
    },
  }))
  await expect(promise).rejects.toBe(finalError)
  expect(calls).toEqual([false, true])
})

test('does not fallback after an attempt has yielded any event', async () => {
  const calls: boolean[] = []
  const original = new Error('too late')
  const rejection = new ToolSearchUnsupportedError(original)
  const emitted: string[] = []
  const generator = withToolSearchFallback({
    signal: new AbortController().signal, retryBudgetRemaining: 1,
    attempt: async function* (forceStandard: boolean) { calls.push(forceStandard); yield 'visible'; throw rejection },
  })
  await expect((async () => { for await (const item of generator) emitted.push(item) })()).rejects.toBe(original)
  expect(emitted).toEqual(['visible'])
  expect(calls).toEqual([false])
})

test.each(['before', 'during'] as const)('honors cancellation %s the first attempt', async when => {
  const controller = new AbortController()
  const calls: boolean[] = []
  if (when === 'before') controller.abort()
  const generator = withToolSearchFallback({
    signal: controller.signal, retryBudgetRemaining: 1,
    attempt: async function* (forceStandard: boolean) {
      calls.push(forceStandard)
      if (when === 'during') controller.abort()
      throw new ToolSearchUnsupportedError(new Error('rejection'))
    },
  })
  try { await collect(generator) } catch { /* cancellation surfaced */ }
  expect(calls).not.toContain(true)
  if (when === 'before') expect(calls).toEqual([])
  else expect(calls).toEqual([false])
})

test('zero retry budget leaves the first rejection untouched', async () => {
  const calls: boolean[] = []
  const original = new Error('rejection')
  const rejection = new ToolSearchUnsupportedError(original)
  const result = collect(withToolSearchFallback({
    signal: new AbortController().signal, retryBudgetRemaining: 0,
    attempt: async function* (forceStandard: boolean) { calls.push(forceStandard); throw rejection },
  }))
  await expect(result).rejects.toBe(original)
  expect(calls).toEqual([false])
})

test('preserves the same compact budget object across attempts', async () => {
  const budget = { remaining: 2 }
  const seen: unknown[] = []
  const values = await collect(withToolSearchFallback({
    signal: new AbortController().signal, retryBudgetRemaining: 1, compactAttemptBudget: budget,
    attempt: async function* (forceStandard: boolean, sharedBudget: typeof budget | undefined) {
      seen.push(sharedBudget)
      if (sharedBudget) sharedBudget.remaining--
      if (!forceStandard) throw new ToolSearchUnsupportedError(new Error('rejection'))
      yield 'ok'
    },
  }))
  expect(values).toEqual(['ok'])
  expect(seen).toEqual([budget, budget])
  expect(seen[0]).toBe(seen[1])
  expect(budget.remaining).toBe(0)
})

test('does not rebuild after the shared compact budget is consumed', async () => {
  const budget = { remaining: 1 }
  const calls: boolean[] = []
  const original = new Error('rejection')
  const rejection = new ToolSearchUnsupportedError(original)
  const result = collect(withToolSearchFallback({
    signal: new AbortController().signal, retryBudgetRemaining: 1, compactAttemptBudget: budget,
    attempt: async function* (forceStandard: boolean, sharedBudget: typeof budget | undefined) {
      calls.push(forceStandard)
      if (sharedBudget) sharedBudget.remaining--
      throw rejection
    },
  }))
  await expect(result).rejects.toBe(original)
  expect(calls).toEqual([false])
})

test('parallel requests do not share fallback or cancellation state', async () => {
  const controller = new AbortController()
  const first: boolean[] = [], second: boolean[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const a = collect(withToolSearchFallback({
    signal: controller.signal, retryBudgetRemaining: 1,
    attempt: async function* (forceStandard: boolean) { first.push(forceStandard); if (!forceStandard) { await gate; throw new ToolSearchUnsupportedError(new Error('a')) }; yield 'a' },
  }))
  const b = collect(withToolSearchFallback({
    signal: new AbortController().signal, retryBudgetRemaining: 1,
    attempt: async function* (forceStandard: boolean) { second.push(forceStandard); if (!forceStandard) throw new ToolSearchUnsupportedError(new Error('b')); yield 'b' },
  }))
  expect(await b).toEqual(['b'])
  controller.abort(); release()
  try { await a } catch { /* cancelled request */ }
  expect(first).toEqual([false])
  expect(second).toEqual([false, true])
})
