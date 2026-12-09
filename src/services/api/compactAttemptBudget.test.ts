import { expect, test } from 'bun:test'
import { createCompactAttemptBudget, takeCompactAttempt } from './compactAttemptBudget.js'

test('independent compact budgets count attempts', () => {
  const a = createCompactAttemptBudget(2), b = createCompactAttemptBudget(1)
  expect(takeCompactAttempt(a)).toBe(true)
  expect(takeCompactAttempt(a)).toBe(true)
  expect(takeCompactAttempt(a)).toBe(false)
  expect(takeCompactAttempt(b)).toBe(true)
  expect(takeCompactAttempt(b)).toBe(false)
  expect(takeCompactAttempt(undefined)).toBe(true)
})
