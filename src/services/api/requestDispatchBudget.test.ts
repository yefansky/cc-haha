import { expect, test } from 'bun:test'
import { createRequestDispatchBudget, tryTakeRequestDispatch } from './requestDispatchBudget.js'
import { createCompactAttemptBudget, takeCompactAttempt } from './compactAttemptBudget.js'

// One unit is one SDK operation dispatched by this client; it does not count
// hidden retries inside an SDK, gateway, or remote service. Both budgets are
// independently debited synchronously immediately before a dispatch.
function send(budget: ReturnType<typeof createRequestDispatchBudget>, signal: AbortSignal) {
  return tryTakeRequestDispatch({ budget, signal })
}

// Model the existing compact debit at the dispatch point. Check both counters
// before either debit, so an exhausted budget cannot consume the other one.
function sendCompact(budget: ReturnType<typeof createRequestDispatchBudget>, signal: AbortSignal, compact: ReturnType<typeof createCompactAttemptBudget>) {
  if (signal.aborted || budget.remaining <= 0 || compact.remaining <= 0) return false
  if (!send(budget, signal)) return false
  return takeCompactAttempt(compact)
}

test.each([0, 1, 2] as const)('permits at most %i total dispatches across first request and fallback', total => {
  const budget = createRequestDispatchBudget(total)
  const signal = new AbortController().signal
  // First create attempt, create retry, then independently rebuilt fallback.
  const steps = [send(budget, signal), send(budget, signal), send(budget, signal)]
  expect(steps).toEqual([0, 1, 2].map(index => index < total))
  expect(budget.remaining).toBe(0)
})

test('a single creation attempt can leave exactly one fallback dispatch', () => {
  const budget = createRequestDispatchBudget(2), signal = new AbortController().signal
  expect(send(budget, signal)).toBe(true)
  expect(budget.remaining).toBe(1)
  expect(send(budget, signal)).toBe(true)
  expect(send(budget, signal)).toBe(false)
})

test('two creation dispatches exhaust the shared budget before fallback rebuild', () => {
  const budget = createRequestDispatchBudget(2), signal = new AbortController().signal
  expect(send(budget, signal)).toBe(true)
  expect(send(budget, signal)).toBe(true)
  expect(send(budget, signal)).toBe(false)
})

test('pre-dispatch cancellation does not debit either budget', () => {
  const budget = createRequestDispatchBudget(2), compact = createCompactAttemptBudget(3), controller = new AbortController()
  controller.abort()
  expect(sendCompact(budget, controller.signal, compact)).toBe(false)
  expect(budget.remaining).toBe(2)
  expect(compact.remaining).toBe(3)
})

test('cancellation between attempts prevents fallback without a second debit', () => {
  const budget = createRequestDispatchBudget(2), compact = createCompactAttemptBudget(3), controller = new AbortController()
  expect(sendCompact(budget, controller.signal, compact)).toBe(true)
  controller.abort()
  expect(sendCompact(budget, controller.signal, compact)).toBe(false)
  expect(budget.remaining).toBe(1)
  expect(compact.remaining).toBe(2)
})

test.each([
  ['request exhausted', 0, 2], ['compact exhausted', 2, 0],
] as const)('%s leaves both counters unchanged', (_name, requestRemaining, compactRemaining) => {
  const budget = createRequestDispatchBudget(requestRemaining), compact = { remaining: compactRemaining }
  expect(sendCompact(budget, new AbortController().signal, compact)).toBe(false)
  expect(budget.remaining).toBe(requestRemaining)
  expect(compact.remaining).toBe(compactRemaining)
})

test('compact and request budgets are distinct, each debited once on success', () => {
  const budget = createRequestDispatchBudget(2), compact = createCompactAttemptBudget(1), signal = new AbortController().signal
  expect(sendCompact(budget, signal, compact)).toBe(true)
  expect(budget.remaining).toBe(1)
  expect(compact.remaining).toBe(0)
  expect(sendCompact(budget, signal, compact)).toBe(false)
  expect(budget.remaining).toBe(1)
})

test('concurrent separate requests do not share counters or cancellation', async () => {
  const a = createRequestDispatchBudget(1), b = createRequestDispatchBudget(2)
  const cancelled = new AbortController(), live = new AbortController()
  cancelled.abort()
  const results = await Promise.all([
    Promise.resolve().then(() => send(a, cancelled.signal)),
    Promise.resolve().then(() => send(b, live.signal)),
    Promise.resolve().then(() => send(b, live.signal)),
    Promise.resolve().then(() => send(b, live.signal)),
  ])
  expect(results).toEqual([false, true, true, false])
  expect(a.remaining).toBe(1)
  expect(b.remaining).toBe(0)
})

test.each([-1, 1.5, NaN, Infinity] as const)('rejects invalid initial dispatch budget %s', invalid => {
  expect(() => createRequestDispatchBudget(invalid)).toThrow()
})
