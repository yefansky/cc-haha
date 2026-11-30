export function shouldTriggerNonStreamingFallbackForEmptyStream({
  hasMessageStart,
  assistantMessageCount,
  stopReason,
}: {
  hasMessageStart: boolean
  assistantMessageCount: number
  stopReason: string | null
}): boolean {
  if (!hasMessageStart) return true
  if (assistantMessageCount > 0) return false
  return stopReason === null || stopReason === 'tool_use'
}

/** A started stream ended before completion; retry only before tool side effects. */
export function shouldRetryInterruptedStream(input: {
  hasMessageStart: boolean
  stopReason: string | null
  messageStopReceived: boolean
  serverToolUseStarted: boolean
  localToolUseCompleted: boolean
  crossedSideEffectBoundary: boolean
  signalAborted: boolean
}): boolean {
  return input.hasMessageStart && input.stopReason === null &&
    !input.messageStopReceived && !input.serverToolUseStarted &&
    !input.localToolUseCompleted && !input.crossedSideEffectBoundary &&
    !input.signalAborted
}
