import { expect, test } from 'bun:test'
import { withRetry } from './withRetry.js'
import { createCompactAttemptBudget } from './compactAttemptBudget.js'

test('exhausted compaction does not create a client or dispatch a request', async () => {
  const budget = createCompactAttemptBudget(1)
  budget.remaining = 0
  let clients = 0, operations = 0
  const result = withRetry(async () => { clients++; return {} as any }, async () => { operations++; return 'ok' },
    { model: 'test', thinkingConfig: { type: 'disabled' }, maxRetries: 0, compactAttemptBudget: budget })
  try { for await (const _ of result) {} } catch { /* expected budget exhaustion */ }
  expect(clients).toBe(0)
  expect(operations).toBe(0)
})

test('abort while client initialization is pending never debits or dispatches', async () => {
  const budget = createCompactAttemptBudget(1), signal = new AbortController()
  let release!: () => void, started!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const clientStarted = new Promise<void>(resolve => { started = resolve })
  let operations = 0
  const result = withRetry(async () => { started(); await gate; return {} as any }, async () => { operations++; return 'ok' },
    { model: 'test', thinkingConfig: { type: 'disabled' }, maxRetries: 0, compactAttemptBudget: budget, signal: signal.signal })
  const pending = result.next().catch(error => error)
  await clientStarted
  signal.abort()
  release()
  await pending
  expect(operations).toBe(0)
  expect(budget.remaining).toBe(1)
})
