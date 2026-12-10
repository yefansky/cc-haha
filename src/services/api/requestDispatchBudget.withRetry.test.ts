import { expect, test } from 'bun:test'
import { withRetry, CannotRetryError } from './withRetry.js'
import { createRequestDispatchBudget, RequestDispatchBudgetExhausted } from './requestDispatchBudget.js'
import { createCompactAttemptBudget } from './compactAttemptBudget.js'

const opts = { model: 'test', thinkingConfig: { type: 'disabled' } as const, maxRetries: 0 }
async function run(gen: AsyncGenerator<any, any>) { let r = await gen.next(); while (!r.done) r = await gen.next(); return r.value }

test('rebuilt retry loops share budget and preserve last error', async () => {
  const budget = createRequestDispatchBudget(1), original = new Error('original')
  let calls = 0
  try { await run(withRetry(async () => ({} as any), async () => { calls++; throw original }, { ...opts, requestDispatchBudget: budget })) } catch {}
  let caught: any
  try { await run(withRetry(async () => ({} as any), async () => { calls++; return 'ok' }, { ...opts, requestDispatchBudget: budget })) } catch (e) { caught = e }
  expect(calls).toBe(1)
  expect(caught).toBeInstanceOf(CannotRetryError)
  expect(caught.originalError).toBeInstanceOf(RequestDispatchBudgetExhausted)
  expect(caught.originalError.lastError).toBe(original)
})

test('client initialization failure consumes neither budget', async () => {
  const request = createRequestDispatchBudget(1), compact = createCompactAttemptBudget(1)
  try { await run(withRetry(async () => { throw new Error('client failed') }, async () => 'never', { ...opts, requestDispatchBudget: request, compactAttemptBudget: compact })) } catch {}
  expect(request.remaining).toBe(1); expect(compact.remaining).toBe(1)
})

test('abort during client initialization consumes neither budget', async () => {
  const request = createRequestDispatchBudget(1), compact = createCompactAttemptBudget(1), controller = new AbortController()
  let release!: () => void, started!: () => void
  const gate = new Promise<void>(r => { release = r }), ready = new Promise<void>(r => { started = r })
  let calls = 0
  const pending = run(withRetry(async () => { started(); await gate; return {} as any }, async () => { calls++; return 'ok' }, { ...opts, requestDispatchBudget: request, compactAttemptBudget: compact, signal: controller.signal })).catch(e => e)
  await ready; controller.abort(); release(); await pending
  expect(calls).toBe(0); expect(request.remaining).toBe(1); expect(compact.remaining).toBe(1)
})

test('concurrent loops cannot exceed a shared budget', async () => {
  const request = createRequestDispatchBudget(1), compact = createCompactAttemptBudget(2)
  let calls = 0
  const start = () => run(withRetry(async () => ({} as any), async () => { calls++; return 'ok' }, { ...opts, requestDispatchBudget: request, compactAttemptBudget: compact })).catch(e => e)
  await Promise.all([start(), start()])
  expect(calls).toBe(1); expect(request.remaining).toBe(0); expect(compact.remaining).toBe(1)
})

test('exhausted compact does not consume request budget', async () => {
  const request = createRequestDispatchBudget(1), compact = createCompactAttemptBudget(1); compact.remaining = 0
  try { await run(withRetry(async () => ({} as any), async () => 'never', { ...opts, requestDispatchBudget: request, compactAttemptBudget: compact })) } catch {}
  expect(request.remaining).toBe(1)
})
