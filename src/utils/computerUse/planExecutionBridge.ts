import { createPlanExecutionEventAdapter, type PlanExecutionAdapterEvent } from './planExecutionEventAdapter.js'
import { createPlanExecutionTracker, type PlanExecutionBinding, type PlanExecutionResult, type PlanExecutionStatus } from './planExecutionTracker.js'

export type PlanExecutionBridgeContext = { sessionId: string; turnNonce: string }
export type PlanExecutionStatusNotice = { requestId: string; status: PlanExecutionStatus | 'ignored'; reason: string }
type Callback = (notice: PlanExecutionStatusNotice) => void
type BindingRecord = { binding: PlanExecutionBinding; callback: Callback }

export class PlanExecutionBridge {
  private readonly tracker = createPlanExecutionTracker()
  private readonly adapter = createPlanExecutionEventAdapter()
  private readonly context: PlanExecutionBridgeContext
  private readonly bindings = new Map<string, BindingRecord>()
  private activeTurn = false
  constructor(context: PlanExecutionBridgeContext) { this.context = context }
  private key(requestId: string): string { return `${this.context.sessionId}\0${requestId}` }
  private emit(result: PlanExecutionResult): void {
    if (!result.requestId) return
    const key = this.key(result.requestId)
    const entry = this.bindings.get(key)
    if (!entry) return
    entry.callback({ requestId: result.requestId, status: result.status, reason: result.reason })
    if (result.status === 'verified' || result.status === 'unknown' || result.status === 'cancelled') this.bindings.delete(key)
  }
  registerDelivered(binding: PlanExecutionBinding, callback: Callback, timeoutMs?: number): PlanExecutionResult {
    if (binding.sessionId !== this.context.sessionId || binding.turnNonce !== this.context.turnNonce) return { accepted: false, status: 'ignored', requestId: binding.requestId, reason: 'bridge_context_mismatch' }
    const result = this.tracker.registerDelivered(binding, timeoutMs, terminal => this.emit(terminal))
    if (result.accepted) {
      this.bindings.set(this.key(binding.requestId), { binding, callback })
      callback({ requestId: binding.requestId, status: 'delivered', reason: 'delivered' })
    }
    return result
  }
  activate(): void { this.activeTurn = true }
  isActive(): boolean { return this.activeTurn }
  ingest(cliMessage: unknown, parentToolUseId?: string): PlanExecutionAdapterEvent[] {
    if (!this.activeTurn) return [{ kind: 'ignored', reason: 'turn_not_active' }]
    const events = this.adapter.ingest(cliMessage, { ...this.context, parentToolUseId })
    for (const item of events) {
      const result = item.kind === 'tool_use'
        ? this.tracker.observeToolUse(item.event)
        : item.kind === 'tool_result'
          ? this.tracker.observeToolResult(item.event)
          : undefined
      if (result) this.emit(result)
    }
    return events
  }
  cancel(sessionId: string, requestId: string): PlanExecutionResult {
    if (sessionId !== this.context.sessionId) return { accepted: false, status: 'ignored', requestId, reason: 'bridge_context_mismatch' }
    const result = this.tracker.cancel(sessionId, requestId); this.emit(result); return result
  }
  timeout(sessionId: string, requestId: string): PlanExecutionResult {
    if (sessionId !== this.context.sessionId) return { accepted: false, status: 'ignored', requestId, reason: 'bridge_context_mismatch' }
    const result = this.tracker.timeout(sessionId, requestId); this.emit(result); return result
  }
  cleanup(sessionId: string, requestId: string): PlanExecutionResult { return this.timeout(sessionId, requestId) }
}

export function createPlanExecutionBridge(context: PlanExecutionBridgeContext): PlanExecutionBridge { return new PlanExecutionBridge(context) }
