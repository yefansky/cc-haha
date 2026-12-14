import { AsyncLocalStorage } from 'node:async_hooks'
import { getChicagoEnabled } from './gates.js'
import { isStoredComputerUseEnabledNow } from './preauthorizedConfig.js'

type RequestGuard = { signal: AbortSignal; isCurrent: () => boolean; isAvailable?: () => boolean }
const requests = new AsyncLocalStorage<RequestGuard>()

/** Keep cancellation scoped to the current tool invocation. */
export function withComputerUseRequest<T>(guard: RequestGuard, run: () => T): T {
  return requests.run(guard, run)
}

export function assertComputerUseRequestActive(): AbortSignal | undefined {
  const guard = requests.getStore()
  if (guard && (guard.signal.aborted || !guard.isCurrent() || guard.isAvailable?.() === false || !getChicagoEnabled() || !isStoredComputerUseEnabledNow())) {
    throw new Error('Computer Use is disabled, cancelled, or its session changed before dispatch')
  }
  return guard?.signal
}
