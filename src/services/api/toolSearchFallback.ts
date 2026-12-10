import { APIUserAbortError } from '@anthropic-ai/sdk'

// Internal control signal: callers must validate the rejection and dispatch
// boundary before creating it. It does not establish remote idempotency.
export class ToolSearchUnsupportedError extends Error {
  constructor(readonly originalError: unknown) {
    super('Tool search protocol rejected')
  }
}

export async function* withToolSearchFallback<T, B extends { remaining: number }>(input: {
  attempt: (forceStandard: boolean, budget: B | undefined) => AsyncGenerator<T, void>
  signal: AbortSignal
  retryBudgetRemaining: number
  requestDispatchBudget?: import('./requestDispatchBudget.js').RequestDispatchBudget
  compactAttemptBudget?: B
}): AsyncGenerator<T, void> {
  if (input.signal.aborted) throw new APIUserAbortError()
  let emitted = false
  try {
    for await (const item of input.attempt(false, input.compactAttemptBudget)) {
      emitted = true
      yield item
    }
    return
  } catch (error) {
    if (input.signal.aborted) throw new APIUserAbortError()
    if (!(error instanceof ToolSearchUnsupportedError)) throw error
    if (emitted || !Number.isFinite(input.retryBudgetRemaining) || input.retryBudgetRemaining < 1 ||
        (input.requestDispatchBudget !== undefined && (!Number.isSafeInteger(input.requestDispatchBudget.remaining) || input.requestDispatchBudget.remaining <= 0)) ||
        (input.compactAttemptBudget !== undefined && input.compactAttemptBudget.remaining <= 0)) throw error.originalError
  }
  if (input.signal.aborted) throw new APIUserAbortError()
  yield* input.attempt(true, input.compactAttemptBudget)
}
