/** Experiment primitive only: no production caller until all dispatch paths are wired. */
export type CompactAttemptBudget = { remaining: number; lastError?: unknown }
export function createCompactAttemptBudget(attempts: number): CompactAttemptBudget {
  if (!Number.isSafeInteger(attempts) || attempts < 1) throw new RangeError('attempts must be a positive integer')
  return { remaining: attempts }
}
export function takeCompactAttempt(budget: CompactAttemptBudget | undefined): boolean {
  if (!budget) return true
  if (budget.remaining <= 0) return false
  budget.remaining--
  return true
}

export class CompactBudgetExhausted extends Error {
  constructor(readonly lastError?: unknown) {
    super(lastError instanceof Error ? lastError.message : 'Compaction request budget exhausted')
    this.name = 'CompactBudgetExhausted'
  }
}
