import { APIError } from '@anthropic-ai/sdk'

// Matching this narrow synthetic contract alone does not prove the proxy did
// not execute a remote action. The caller must enforce the dispatch boundary.
export function isExplicitToolReferenceRejection(input: {
  error: unknown
  requestToolReferencePaths: readonly string[]
  signalAborted: boolean
  retryBudgetRemaining: number
}): boolean {
  if (input.signalAborted || !Number.isFinite(input.retryBudgetRemaining) || input.retryBudgetRemaining < 1) return false
  if (!(input.error instanceof APIError) || input.error.status !== 400) return false
  const body = input.error.error
  if (!body || typeof body !== 'object' || !('error' in body)) return false
  const detail = body.error
  if (!detail || typeof detail !== 'object' || !('type' in detail) || !('param' in detail) || !('message' in detail)) return false
  if (detail.type !== 'invalid_request_error' || typeof detail.param !== 'string' || typeof detail.message !== 'string') return false
  return input.requestToolReferencePaths.includes(detail.param) &&
    detail.message === `${detail.param}: tool_reference is not supported`
}
