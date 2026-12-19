import { afterEach, describe, expect, test } from 'bun:test'
import { createPlanExecutionTracker, type PlanToolResultEvent, type PlanToolUseEvent } from './planExecutionTracker.js'

const binding = { requestId: 'r1', sessionId: 's1', turnNonce: 'turn-1', recipe: { id: 'recipe' }, inputs: { x: 1, y: 2 }, allowedTargets: [{ role: 'button', name: 'Save' }] }
const use = (overrides: Partial<PlanToolUseEvent> = {}): PlanToolUseEvent => ({ sessionId: 's1', turnNonce: 'turn-1', toolName: 'computer_run_plan', toolUseId: 'tool-1', input: { recipe: binding.recipe, inputs: binding.inputs, allowed_targets: binding.allowedTargets }, ...overrides })
const result = (overrides: Partial<PlanToolResultEvent> = {}): PlanToolResultEvent => ({ sessionId: 's1', turnNonce: 'turn-1', toolUseId: 'tool-1', content: JSON.stringify({ ok: true, outcome: 'success', reason: 'verified', finalVerified: true, receipts: [{ delivery: 'delivered', effect: 'verified' }] }), ...overrides })

afterEach(() => {})

describe('plan execution tracker', () => {
  test('binds only the matching session, turn, input digest and parent, then verifies a formal result', () => {
    const tracker = createPlanExecutionTracker(); expect(tracker.registerDelivered(binding, 10_000).status).toBe('delivered')
    expect(tracker.observeToolUse(use({ sessionId: 'other' })).status).toBe('ignored')
    expect(tracker.observeToolUse(use({ input: { recipe: { id: 'other' }, inputs: {}, allowed_targets: [] } })).status).toBe('ignored')
    expect(tracker.observeToolUse(use()).status).toBe('executing')
    expect(tracker.observeToolResult(result()).status).toBe('verified')
    expect(tracker.get('s1', 'r1')).toBe('verified')
  })

  test('does not associate manual plans or text-only request IDs', () => {
    const tracker = createPlanExecutionTracker(); expect(tracker.observeToolUse(use()).status).toBe('ignored')
    expect(tracker.registerDelivered(binding).status).toBe('delivered')
    expect(tracker.observeToolUse(use({ toolName: 'computer_click' })).status).toBe('ignored')
    expect(tracker.observeToolUse(use({ input: { text: 'requestId=r1' } })).status).toBe('ignored')
    expect(tracker.get('s1', 'r1')).toBe('delivered')
  })

  test('turns errors, malformed results, wrong tool IDs and timeout into safe terminal states', () => {
    const tracker = createPlanExecutionTracker(); tracker.registerDelivered(binding, 10_000); tracker.observeToolUse(use())
    expect(tracker.observeToolResult(result({ isError: true })).status).toBe('unknown')
    expect(tracker.observeToolResult(result()).status).toBe('ignored')
    const second = createPlanExecutionTracker(); second.registerDelivered({ ...binding, requestId: 'r2' }, 10_000); second.observeToolUse(use({ toolUseId: 'tool-2' }))
    expect(second.observeToolResult(result({ toolUseId: 'wrong' })).status).toBe('ignored')
    expect(second.timeout('s1', 'r2').status).toBe('unknown')
  })

  test('requires finalVerified and never reopens cancelled or verified requests', () => {
    const tracker = createPlanExecutionTracker(); tracker.registerDelivered(binding, 10_000); tracker.observeToolUse(use())
    expect(tracker.observeToolResult(result({ content: JSON.stringify({ ok: true, outcome: 'success', finalVerified: false }) })).status).toBe('unknown')
    expect(tracker.observeToolUse(use()).status).toBe('ignored')
    const cancelled = createPlanExecutionTracker(); cancelled.registerDelivered({ ...binding, requestId: 'r3' }, 10_000); expect(cancelled.cancel('s1', 'r3').status).toBe('cancelled'); expect(cancelled.observeToolUse(use({ input: { recipe: binding.recipe, inputs: binding.inputs, allowed_targets: binding.allowedTargets } })).status).toBe('ignored')
  })

  test('accepts the normal RunReport receipt shape and rejects unverified receipts', () => {
    const tracker = createPlanExecutionTracker(); tracker.registerDelivered({ ...binding, requestId: 'run-report' }, 10_000); tracker.observeToolUse(use({ toolUseId: 'run-tool' }))
    expect(tracker.observeToolResult(result({ toolUseId: 'run-tool', content: JSON.stringify({ ok: true, outcome: 'success', reason: 'verified', receipts: [{ delivery: 'delivered', effect: 'verified' }] }) })).status).toBe('verified')
    const failed = createPlanExecutionTracker(); failed.registerDelivered({ ...binding, requestId: 'bad-receipt' }, 10_000); failed.observeToolUse(use({ toolUseId: 'bad-tool' })); expect(failed.observeToolResult(result({ toolUseId: 'bad-tool', content: JSON.stringify({ ok: true, outcome: 'success', reason: 'verified', receipts: [{ delivery: 'delivered', effect: 'not_verified' }] }) })).status).toBe('unknown')
  })

  test('allows one active binding per turn and bounds malformed result content', () => {
    const tracker = createPlanExecutionTracker(); expect(tracker.registerDelivered(binding, 10_000).status).toBe('delivered'); expect(tracker.registerDelivered({ ...binding, requestId: 'r2' }, 10_000).reason).toBe('turn_already_bound')
    expect(tracker.observeToolUse(use()).status).toBe('executing')
    expect(tracker.observeToolResult(result({ content: 'x'.repeat(70_000) })).status).toBe('unknown')
    expect(tracker.observeToolUse(use({ sessionId: '', toolUseId: '' })).status).toBe('ignored')
  })
})
