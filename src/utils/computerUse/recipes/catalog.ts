/** These describe proposed contract nodes, not connected product capabilities. */
export const recipeNodeCatalog = [
  { kind: 'observe', purpose: 'Capture fresh scoped control evidence.', sideEffect: 'read', result: 'observation or unavailable' },
  { kind: 'branch', purpose: 'Choose true, false or unknown using observed evidence.', sideEffect: 'none', result: 'one successor' },
  { kind: 'click', purpose: 'Request one scoped control click and verify its declared effect.', sideEffect: 'input', result: 'delivery and effect evidence' },
  { kind: 'independentGroup', purpose: 'Propose independent clicks and verify the group.', sideEffect: 'input', result: 'per-action evidence and group verification' },
  { kind: 'wait', purpose: 'Wait for evidence within a deadline.', sideEffect: 'read', result: 'ready, timeout or unknown' },
  { kind: 'read', purpose: 'Bind a declared output to a control field.', sideEffect: 'read', result: 'typed value or unavailable' },
  { kind: 'call', purpose: 'Call a bounded subplan with explicit mappings.', sideEffect: 'depends on subplan', result: 'subplan result' },
  { kind: 'finish', purpose: 'Finish successfully, fail or pause.', sideEffect: 'none', result: 'outcome and evidence' },
] as const

export const recipeContractStatus = 'proposed_not_connected' as const
