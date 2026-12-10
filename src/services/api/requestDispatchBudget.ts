// Experimental primitive. One unit represents one client SDK operation;
// it cannot count retries performed by the SDK, proxy, or provider.
export type RequestDispatchBudget = { remaining: number }

export function createRequestDispatchBudget(maxDispatches: number): RequestDispatchBudget {
  if (!Number.isSafeInteger(maxDispatches) || maxDispatches < 0) throw new RangeError('maxDispatches must be a nonnegative safe integer')
  return { remaining: maxDispatches }
}

export function tryTakeRequestDispatch(input: { budget: RequestDispatchBudget; signal: AbortSignal }): boolean {
  if (input.signal.aborted || !Number.isSafeInteger(input.budget.remaining) || input.budget.remaining <= 0) return false
  input.budget.remaining--
  return true
}
