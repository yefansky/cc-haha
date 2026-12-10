/** Counts client SDK dispatches across retry-loop rebuilds, not SDK-internal retries. */
export type RequestDispatchBudget = { remaining: number; lastError?: unknown }
export function createRequestDispatchBudget(maxDispatches: number): RequestDispatchBudget {
  if (!Number.isSafeInteger(maxDispatches) || maxDispatches < 0) throw new RangeError('maxDispatches must be a non-negative integer')
  return { remaining: maxDispatches }
}
export function tryTakeRequestDispatch({ budget, signal }: { budget: RequestDispatchBudget; signal?: AbortSignal }): boolean {
  if (signal?.aborted || !Number.isSafeInteger(budget.remaining) || budget.remaining <= 0) return false
  budget.remaining--
  return true
}
export class RequestDispatchBudgetExhausted extends Error {
  constructor(readonly lastError?: unknown) {
    super(lastError instanceof Error ? lastError.message : 'Request dispatch budget exhausted')
    this.name = 'RequestDispatchBudgetExhausted'
  }
}
