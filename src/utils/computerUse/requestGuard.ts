import { AsyncLocalStorage } from 'node:async_hooks'
import { getChicagoEnabled } from './gates.js'
import { isStoredComputerUseEnabledNow } from './preauthorizedConfig.js'

type RequestGuard = { signal: AbortSignal; isCurrent: () => boolean; isAvailable?: () => boolean }
export type LegacyWindowsIdentity = Readonly<{ pid: number; rootHwnd: string; executable: string; processCreated: string }>
type WindowsHit = Readonly<{ x: number; y: number; identity: LegacyWindowsIdentity | null }>
type WindowsInputContext = { foreground: LegacyWindowsIdentity | null; hits: WindowsHit[] }
const requests = new AsyncLocalStorage<RequestGuard & { windowsInput?: WindowsInputContext }>()

/** Carries revocation checks through the legacy helper's asynchronous preparation. Grants no permission. */
export function withComputerUseRequest<T>(guard: RequestGuard, run: () => T): T {
  // Each tool invocation starts empty, even when the same turn/signal is reused.
  return requests.run({ signal: guard.signal, isCurrent: guard.isCurrent, isAvailable: guard.isAvailable }, run)
}

function windowsIdentity(value: unknown): LegacyWindowsIdentity | null {
  if (!value || typeof value !== 'object') return null
  const identity = value as Record<string, unknown>
  if (!Number.isSafeInteger(identity.pid) || (identity.pid as number) <= 0 ||
      typeof identity.rootHwnd !== 'string' || !/^[1-9]\d*$/.test(identity.rootHwnd) ||
      typeof identity.executable !== 'string' || !identity.executable ||
      typeof identity.processCreated !== 'string' || !identity.processCreated) return null
  return Object.freeze({ pid: identity.pid as number, rootHwnd: identity.rootHwnd,
    executable: identity.executable, processCreated: identity.processCreated })
}

/** These observations travel only through the current tool call, never model arguments. */
export function recordLegacyWindowsForeground(value: unknown): void {
  const request = requests.getStore()
  if (request) request.windowsInput = { foreground: windowsIdentity(value), hits: [] }
}
export function recordLegacyWindowsHit(x: unknown, y: unknown, value: unknown): void {
  const context = requests.getStore()?.windowsInput
  if (!context || typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return
  context.hits = context.hits.filter(hit => hit.x !== x || hit.y !== y)
  context.hits.push(Object.freeze({ x, y, identity: windowsIdentity(value) }))
}
export function legacyWindowsInputContext(): string {
  return JSON.stringify(requests.getStore()?.windowsInput ?? null)
}
export function assertComputerUseRequestActive(): AbortSignal | undefined {
  const guard = requests.getStore()
  if (guard && (guard.signal.aborted || !guard.isCurrent() || guard.isAvailable?.() === false || !getChicagoEnabled() || !isStoredComputerUseEnabledNow())) {
    throw new Error('Computer Use is disabled, cancelled, or its session changed before dispatch')
  }
  return guard?.signal
}
