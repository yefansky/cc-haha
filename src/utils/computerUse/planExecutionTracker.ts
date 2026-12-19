import { createHash } from 'node:crypto'

export type PlanExecutionStatus = 'delivered' | 'executing' | 'verified' | 'unknown' | 'cancelled'
export type PlanExecutionBinding = {
  requestId: string
  sessionId: string
  turnNonce: string
  recipe: unknown
  inputs: unknown
  allowedTargets: unknown
  parentToolUseId?: string
}
export type PlanToolUseEvent = {
  sessionId: string
  turnNonce: string
  toolName: string
  toolUseId: string
  parentToolUseId?: string
  input: unknown
}
export type PlanToolResultEvent = {
  sessionId: string
  turnNonce: string
  toolUseId: string
  parentToolUseId?: string
  content: unknown
  isError?: boolean
}
export type PlanExecutionResult = {
  accepted: boolean
  status: PlanExecutionStatus | 'ignored'
  requestId?: string
  reason: string
}
type RecordEntry = Pick<PlanExecutionBinding, 'requestId' | 'sessionId' | 'turnNonce' | 'parentToolUseId'> & {
  digest: string
  status: PlanExecutionStatus
  toolUseId?: string
  timer?: ReturnType<typeof setTimeout>
  historyTimer?: ReturnType<typeof setTimeout>
  onTimeout?: (result: PlanExecutionResult) => void
}

const PLAN_TOOL_NAME = 'computer_run_plan'
const DEFAULT_TIMEOUT_MS = 30_000
const HISTORY_TTL_MS = 60_000
const MAX_RECORDS = 256
const MAX_RESULT_BYTES = 64 * 1024

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)]))
}

export function planExecutionDigest(input: Pick<PlanExecutionBinding, 'recipe' | 'inputs' | 'allowedTargets'> | Pick<PlanToolUseEvent, 'input'>): string {
  const value = 'recipe' in input
    ? { recipe: input.recipe, inputs: input.inputs, allowed_targets: input.allowedTargets }
    : (() => {
        const raw = input.input && typeof input.input === 'object' ? input.input as Record<string, unknown> : {}
        return { recipe: raw.recipe, inputs: raw.inputs, allowed_targets: raw.allowed_targets }
      })()
  return createHash('sha256').update(JSON.stringify(stable(value))).digest('hex')
}

function resultPayload(content: unknown): Record<string, unknown> | undefined {
  try { if (Buffer.byteLength(JSON.stringify(content)) > MAX_RESULT_BYTES) return undefined } catch { return undefined }
  let value = content
  if (Array.isArray(value)) {
    const text = value.find(item => item && typeof item === 'object' && (item as Record<string, unknown>).type === 'text')
    value = text && typeof text === 'object' ? (text as Record<string, unknown>).text : undefined
  }
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return undefined }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}
function verifiedPayload(payload: Record<string, unknown> | undefined): boolean {
  if (!payload || payload.ok !== true || payload.outcome !== 'success' || payload.reason !== 'verified') return false
  if (payload.finalVerified === true) return true
  if (!Array.isArray(payload.receipts) || payload.receipts.length > 256) return false
  return payload.receipts.every(item => item && typeof item === 'object' && (item as Record<string, unknown>).delivery === 'delivered' && (item as Record<string, unknown>).effect === 'verified')
}

export class PlanExecutionTracker {
  private readonly records = new Map<string, RecordEntry>()
  private key(sessionId: string, requestId: string): string { return `${sessionId}\0${requestId}` }
  private prune(): void {
    for (const [key, record] of this.records) {
      if (record.status !== 'delivered' && record.status !== 'executing' && !record.historyTimer) this.records.delete(key)
    }
    while (this.records.size > MAX_RECORDS) {
      const removable = [...this.records.entries()].find(([, record]) => record.status !== 'delivered' && record.status !== 'executing')
      if (!removable) break
      if (removable[1].historyTimer) clearTimeout(removable[1].historyTimer)
      this.records.delete(removable[0])
    }
  }
  private terminal(record: RecordEntry, status: Exclude<PlanExecutionStatus, 'delivered' | 'executing'>): PlanExecutionResult {
    if (record.status !== 'delivered' && record.status !== 'executing') return { accepted: false, status: 'ignored', requestId: record.requestId, reason: 'terminal' }
    if (record.timer) clearTimeout(record.timer)
    record.timer = undefined
    record.status = status
    record.historyTimer = setTimeout(() => {
      const key = this.key(record.sessionId, record.requestId)
      if (this.records.get(key) === record) this.records.delete(key)
    }, HISTORY_TTL_MS)
    record.historyTimer.unref?.()
    return { accepted: true, status, requestId: record.requestId, reason: status }
  }
  registerDelivered(binding: PlanExecutionBinding, timeoutMs = DEFAULT_TIMEOUT_MS, onTimeout?: (result: PlanExecutionResult) => void): PlanExecutionResult {
    this.prune()
    if (!binding.sessionId || !binding.requestId || !binding.turnNonce) return { accepted: false, status: 'ignored', reason: 'binding_missing' }
    const key = this.key(binding.sessionId, binding.requestId)
    if (this.records.has(key)) return { accepted: false, status: 'ignored', requestId: binding.requestId, reason: 'request_replayed' }
    if ([...this.records.values()].some(item => item.sessionId === binding.sessionId && item.turnNonce === binding.turnNonce && (item.status === 'delivered' || item.status === 'executing'))) return { accepted: false, status: 'ignored', requestId: binding.requestId, reason: 'turn_already_bound' }
    const record: RecordEntry = { requestId: binding.requestId, sessionId: binding.sessionId, turnNonce: binding.turnNonce, parentToolUseId: binding.parentToolUseId, digest: planExecutionDigest(binding), status: 'delivered', onTimeout }
    record.timer = setTimeout(() => { if (record.status === 'delivered' || record.status === 'executing') record.onTimeout?.(this.terminal(record, 'unknown')) }, Math.max(1, timeoutMs))
    record.timer.unref?.()
    this.records.set(key, record)
    return { accepted: true, status: 'delivered', requestId: binding.requestId, reason: 'delivered' }
  }
  observeToolUse(event: PlanToolUseEvent): PlanExecutionResult {
    if (!event.sessionId || !event.turnNonce || !event.toolUseId) return { accepted: false, status: 'ignored', reason: 'tool_use_identity_missing' }
    const candidates = [...this.records.values()].filter(record => record.sessionId === event.sessionId && record.turnNonce === event.turnNonce && record.status === 'delivered')
    const record = candidates.find(item => item.digest === planExecutionDigest(event) && item.parentToolUseId === event.parentToolUseId)
    if (!record || event.toolName !== PLAN_TOOL_NAME) return { accepted: false, status: 'ignored', reason: 'tool_use_not_bound' }
    record.status = 'executing'
    record.toolUseId = event.toolUseId
    return { accepted: true, status: 'executing', requestId: record.requestId, reason: 'tool_use_bound' }
  }
  observeToolResult(event: PlanToolResultEvent): PlanExecutionResult {
    if (!event.sessionId || !event.turnNonce || !event.toolUseId) return { accepted: false, status: 'ignored', reason: 'tool_result_identity_missing' }
    const record = [...this.records.values()].find(item => item.sessionId === event.sessionId && item.turnNonce === event.turnNonce && item.toolUseId === event.toolUseId)
    if (!record || record.status !== 'executing' || record.parentToolUseId !== event.parentToolUseId) return { accepted: false, status: 'ignored', reason: 'tool_result_not_bound' }
    const payload = resultPayload(event.content)
    if (event.isError || !verifiedPayload(payload)) return this.terminal(record, 'unknown')
    return this.terminal(record, 'verified')
  }
  cancel(sessionId: string, requestId: string): PlanExecutionResult {
    const record = this.records.get(this.key(sessionId, requestId))
    return record ? this.terminal(record, 'cancelled') : { accepted: false, status: 'ignored', requestId, reason: 'request_not_found' }
  }
  timeout(sessionId: string, requestId: string): PlanExecutionResult {
    const record = this.records.get(this.key(sessionId, requestId))
    return record && (record.status === 'delivered' || record.status === 'executing') ? this.terminal(record, 'unknown') : { accepted: false, status: 'ignored', requestId, reason: 'request_not_found' }
  }
  get(sessionId: string, requestId: string): PlanExecutionStatus | undefined { return this.records.get(this.key(sessionId, requestId))?.status }
}

export function createPlanExecutionTracker(): PlanExecutionTracker { return new PlanExecutionTracker() }
