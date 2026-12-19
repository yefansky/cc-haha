import { describe, expect, test } from 'bun:test'
import { createPlanExecutionBridge } from './planExecutionBridge.js'
import type { PlanToolResultEvent, PlanToolUseEvent } from './planExecutionTracker.js'

const binding = { requestId: 'r1', sessionId: 's1', turnNonce: 'turn-1', recipe: { id: 'recipe' }, inputs: { x: 1 }, allowedTargets: [] }
const use = (overrides: Partial<PlanToolUseEvent> = {}): PlanToolUseEvent => ({ sessionId: 's1', turnNonce: 'turn-1', toolName: 'computer_run_plan', toolUseId: 'tool-1', input: { recipe: binding.recipe, inputs: binding.inputs, allowed_targets: binding.allowedTargets }, ...overrides })
const result = (overrides: Partial<PlanToolResultEvent> = {}): PlanToolResultEvent => ({ sessionId: 's1', turnNonce: 'turn-1', toolUseId: 'tool-1', content: JSON.stringify({ ok: true, outcome: 'success', reason: 'verified', finalVerified: true, receipts: [{ delivery: 'delivered', effect: 'verified' }] }), ...overrides })

describe('plan execution bridge', () => {
  test('delivers status callbacks through executing to verified', () => {
    const bridge = createPlanExecutionBridge({ sessionId: 's1', turnNonce: 'turn-1' }); const notices: string[] = []
    expect(bridge.registerDelivered(binding, notice => notices.push(`${notice.status}:${notice.reason}`), 10_000).status).toBe('delivered')
    bridge.activate()
    bridge.ingest({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'computer_run_plan', input: { recipe: binding.recipe, inputs: binding.inputs, allowed_targets: binding.allowedTargets } }] } })
    bridge.ingest({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: result().content }] } })
    expect(notices).toEqual(['delivered:delivered', 'executing:tool_use_bound', 'verified:verified'])
  })

  test('terminal callback is removed and late events cannot reopen a cancelled plan', () => {
    const bridge = createPlanExecutionBridge({ sessionId: 's1', turnNonce: 'turn-1' }); const notices: string[] = []
    bridge.registerDelivered(binding, notice => notices.push(notice.status), 10_000); expect(bridge.cancel('s1', 'r1').status).toBe('cancelled')
    bridge.ingest({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'computer_run_plan', input: { recipe: binding.recipe, inputs: binding.inputs, allowed_targets: binding.allowedTargets } }] } }); expect(notices).toEqual(['delivered', 'cancelled'])
  })

  test('keeps sessions and turns isolated and reports malformed result as unknown', () => {
    const bridge = createPlanExecutionBridge({ sessionId: 's1', turnNonce: 'turn-1' }); const notices: string[] = []
    expect(bridge.registerDelivered({ ...binding, sessionId: 's2' }, notice => notices.push(notice.status)).reason).toBe('bridge_context_mismatch')
    bridge.registerDelivered(binding, notice => notices.push(notice.status), 10_000); bridge.activate(); bridge.ingest({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'computer_run_plan', input: { recipe: binding.recipe, inputs: binding.inputs, allowed_targets: binding.allowedTargets } }] } })
    bridge.ingest({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: '{malformed' }] } }); expect(notices).toEqual(['delivered', 'executing', 'unknown'])
  })

  test('emits exactly one timeout unknown and removes the callback', async () => {
    const bridge = createPlanExecutionBridge({ sessionId: 's1', turnNonce: 'turn-1' }); const notices: string[] = []
    bridge.registerDelivered(binding, notice => notices.push(notice.status), 5)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(notices).toEqual(['delivered', 'unknown'])
    expect(bridge.timeout('s1', 'r1').status).toBe('ignored')
    expect(notices).toEqual(['delivered', 'unknown'])
  })
})
