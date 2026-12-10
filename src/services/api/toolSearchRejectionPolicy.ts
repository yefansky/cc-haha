import { APIError } from '@anthropic-ai/sdk'

// Call only on the final messages passed to the SDK, after normalization and
// cache insertion. Do not recursively inspect arbitrary tool input or text.
export function getToolReferencePaths(messages: readonly unknown[]): string[] {
  const paths: string[] = []
  messages.forEach((message, i) => {
    if (!message || typeof message !== 'object' || !('role' in message) || message.role !== 'user' || !('content' in message) || !Array.isArray(message.content)) return
    message.content.forEach((block: unknown, j: number) => {
      if (!block || typeof block !== 'object' || !('type' in block) || block.type !== 'tool_result' || !('content' in block) || !Array.isArray(block.content)) return
      block.content.forEach((entry: unknown, k: number) => {
        if (entry && typeof entry === 'object' && 'type' in entry && entry.type === 'tool_reference') paths.push(`messages.${i}.content.${j}.content.${k}.type`)
      })
    })
  })
  return paths
}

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
