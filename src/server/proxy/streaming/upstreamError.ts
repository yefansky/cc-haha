/** Only a known provider-side transient error is safe to classify as retryable. */
export function isRetryableUpstreamStreamError(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const outer = value as Record<string, unknown>
  const response = outer.response && typeof outer.response === 'object'
    ? outer.response as Record<string, unknown> : undefined
  const error = outer.error ?? response?.error
  if (!error || typeof error !== 'object') return false
  const fields = error as Record<string, unknown>
  return fields.type === 'upstream_error' || fields.code === 'upstream_error'
}
