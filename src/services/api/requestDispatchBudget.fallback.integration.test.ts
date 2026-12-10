import { expect, test } from 'bun:test'
import { APIError, APIUserAbortError } from '@anthropic-ai/sdk'
import { withRetry, CannotRetryError } from './withRetry.js'
import { withToolSearchFallback, ToolSearchUnsupportedError } from './toolSearchFallback.js'
import { createRequestDispatchBudget } from './requestDispatchBudget.js'
import { createCompactAttemptBudget } from './compactAttemptBudget.js'

const makeError = (status: number, message: string) => new APIError(status, { type: 'error', error: { type: 'invalid_request_error', message } }, message, new Headers({ 'retry-after': '0' }))
const collect = async (g: AsyncGenerator<unknown, void>) => { const items = []; for await (const item of g) items.push(item); return items }
const opts = { model: 'test', thinkingConfig: { type: 'disabled' } as const }

function fixture(input: { responses: Array<unknown>, requestCount: number, compactCount?: number, maxRetries?: number, controller?: AbortController }) {
  const budget = createRequestDispatchBudget(input.requestCount)
  const compact = input.compactCount === undefined ? undefined : createCompactAttemptBudget(input.compactCount)
  const controller = input.controller ?? new AbortController()
  const modes: boolean[] = [], dispatches: boolean[] = [], seenCompact: unknown[] = []
  const firstError = input.responses.find(e => e instanceof APIError && e.status === 400)
  const generator = withToolSearchFallback({
    signal: controller.signal, retryBudgetRemaining: 1, requestDispatchBudget: budget, compactAttemptBudget: compact,
    attempt: async function* (standard, sharedCompact) {
      modes.push(standard); seenCompact.push(sharedCompact)
      try {
        const result = withRetry(async () => ({} as any), async () => {
          dispatches.push(standard)
          const response = input.responses.shift()
          if (response instanceof Error) throw response
          return response
        }, { ...opts, maxRetries: input.maxRetries ?? 0, signal: controller.signal, requestDispatchBudget: budget, compactAttemptBudget: sharedCompact })
        let item = await result.next()
        // Buffer retry notifications to model a pre-output fallback boundary.
        while (!item.done) { item = await result.next() }
        yield item.value
      } catch (error) {
        if (!standard && error instanceof CannotRetryError && error.originalError === firstError) throw new ToolSearchUnsupportedError(firstError)
        throw error
      }
    },
  })
  return { generator, budget, compact, controller, modes, dispatches, seenCompact }
}

test('400 converts to fallback signal and rebuild shares both budgets without double debit', async () => {
  const first = makeError(400, 'unsupported'), f = fixture({ responses: [first, 'ok'], requestCount: 2, compactCount: 2 })
  expect(await collect(f.generator)).toEqual(['ok'])
  expect(f.modes).toEqual([false, true]); expect(f.dispatches).toEqual([false, true])
  expect(f.seenCompact).toEqual([f.compact, f.compact]); expect(f.seenCompact[0]).toBe(f.seenCompact[1])
  expect(f.budget.remaining).toBe(0); expect(f.compact?.remaining).toBe(0)
})

test('retry consumes budget before 400 so exhausted request must not rebuild', async () => {
  const first = makeError(400, 'unsupported'), f = fixture({ responses: [makeError(500, 'transient'), first], requestCount: 2, maxRetries: 1 })
  await expect(collect(f.generator)).rejects.toBe(first)
  expect(f.modes).toEqual([false]); expect(f.dispatches).toEqual([false, false]); expect(f.budget.remaining).toBe(0)
}, 15000)

test('cancellation on first 400 prevents fallback', async () => {
  const controller = new AbortController(), first = makeError(400, 'unsupported')
  const f = fixture({ responses: [first, 'ok'], requestCount: 2, controller })
  controller.abort()
  await expect(collect(f.generator)).rejects.toBeInstanceOf(APIUserAbortError)
  expect(f.modes).toEqual([]); expect(f.budget.remaining).toBe(2)
})

test('second failure is surfaced with its original error and no third dispatch', async () => {
  const first = makeError(400, 'unsupported'), second = makeError(400, 'second'), f = fixture({ responses: [first, second], requestCount: 2 })
  let error: any; try { await collect(f.generator) } catch (e) { error = e }
  expect(error).toBeInstanceOf(CannotRetryError); expect(error.originalError).toBe(second)
  expect(f.modes).toEqual([false, true]); expect(f.dispatches).toEqual([false, true])
})
