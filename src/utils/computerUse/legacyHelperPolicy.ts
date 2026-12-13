/** Validate long-running legacy input before any bootstrap or child dispatch. */
export function legacyHelperTimeout(command: string, payload: Record<string, unknown>): number {
  if (command === 'input_batch' && Array.isArray(payload.actions)) {
    const waits = payload.actions.reduce((total, action) => total +
      (action?.command === 'wait' ? Number(action.payload?.durationMs ?? 0) : 0), 0)
    return Math.max(90_000, Math.ceil(waits) + 10_000)
  }
  if (command !== 'hold_key') return 90_000
  const duration = payload.durationMs
  if (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0 || duration > 100_000 ||
      !Array.isArray(payload.keyNames) || payload.keyNames.length > 64 || !payload.keyNames.every(key => typeof key === 'string' && key.length > 0 && key.length <= 64)) {
    throw new Error('hold_key requires key names and a finite durationMs between 0 and 100000')
  }
  return Math.max(90_000, Math.ceil(duration) + 10_000)
}
