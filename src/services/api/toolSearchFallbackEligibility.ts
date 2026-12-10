// A local guard only. The caller must independently establish the remote
// rejection's semantics and populate every field from this request's snapshot.
export type ToolSearchFallbackSnapshot = {
  experimentalEnabled: boolean
  useToolSearch: boolean
  firstAttempt: boolean
  signalAborted: boolean
  creationRetryBudgetRemaining: number
  streamRetryBudgetRemaining: number
  compactBudgetRemaining?: number
  cachedMCEnabled: boolean
  cacheEditingHeaderLatched: boolean
  searchBetaExclusivelyAdded: boolean
  hasExtraBody: boolean
  hasExtraToolSchemas: boolean
  hasAdvisor: boolean
  transport: string
  trustedNoRemoteExecutionOnReject: boolean
}

export function isToolSearchFallbackEligible(s: ToolSearchFallbackSnapshot): boolean {
  const positive = (n: number) => Number.isFinite(n) && n >= 1
  return s.experimentalEnabled === true && s.useToolSearch === true && s.firstAttempt === true &&
    s.signalAborted === false && positive(s.creationRetryBudgetRemaining) &&
    positive(s.streamRetryBudgetRemaining) &&
    (s.compactBudgetRemaining === undefined || positive(s.compactBudgetRemaining)) &&
    s.cachedMCEnabled === false && s.cacheEditingHeaderLatched === false &&
    s.searchBetaExclusivelyAdded === true && s.hasExtraBody === false &&
    s.hasExtraToolSchemas === false && s.hasAdvisor === false &&
    s.transport === 'direct-anthropic' && s.trustedNoRemoteExecutionOnReject === true
}
