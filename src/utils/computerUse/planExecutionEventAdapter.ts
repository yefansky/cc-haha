import type { PlanToolResultEvent, PlanToolUseEvent } from './planExecutionTracker.js'

export type PlanExecutionAdapterContext = { sessionId: string; turnNonce: string; parentToolUseId?: string }
export type PlanExecutionAdapterEvent =
  | { kind: 'tool_use'; event: PlanToolUseEvent }
  | { kind: 'tool_result'; event: PlanToolResultEvent }
  | { kind: 'ignored'; reason: string }
type ActiveToolBlock = { toolName: string; toolUseId: string; inputJson: string; oversized: boolean }
const MAX_TOOL_INPUT_BYTES = 64 * 1024

function contextValid(context: PlanExecutionAdapterContext): boolean { return typeof context.sessionId === 'string' && context.sessionId.length > 0 && typeof context.turnNonce === 'string' && context.turnNonce.length > 0 }
function toolUseEvent(context: PlanExecutionAdapterContext, block: Record<string, unknown>): PlanExecutionAdapterEvent {
  if (typeof block.id !== 'string' || !block.id || typeof block.name !== 'string' || !block.name || !Object.hasOwn(block, 'input')) return { kind: 'ignored', reason: 'tool_use_missing_fields' }
  return { kind: 'tool_use', event: { sessionId: context.sessionId, turnNonce: context.turnNonce, parentToolUseId: context.parentToolUseId, toolName: block.name, toolUseId: block.id, input: block.input } }
}

export class PlanExecutionEventAdapter {
  private readonly active = new Map<string, ActiveToolBlock>()
  private blockKey(context: PlanExecutionAdapterContext, index: unknown): string { return `${context.sessionId}\0${context.turnNonce}\0${String(index ?? 0)}` }
  ingest(cliMessage: unknown, context: PlanExecutionAdapterContext): PlanExecutionAdapterEvent[] {
    if (!contextValid(context) || !cliMessage || typeof cliMessage !== 'object') return [{ kind: 'ignored', reason: 'context_or_message_invalid' }]
    const message = cliMessage as Record<string, unknown>
    if (message.type === 'assistant') {
      const content = (message.message as Record<string, unknown> | undefined)?.content
      if (!Array.isArray(content)) return []
      return content.flatMap(block => block && typeof block === 'object' && (block as Record<string, unknown>).type === 'tool_use' ? [toolUseEvent(context, block as Record<string, unknown>)] : [])
    }
    if (message.type === 'user') {
      const content = (message.message as Record<string, unknown> | undefined)?.content
      if (!Array.isArray(content)) return []
      return content.flatMap<PlanExecutionAdapterEvent>(block => {
        if (!block || typeof block !== 'object' || (block as Record<string, unknown>).type !== 'tool_result') return []
        const value = block as Record<string, unknown>
        if (typeof value.tool_use_id !== 'string' || !value.tool_use_id) return [{ kind: 'ignored' as const, reason: 'tool_result_missing_id' }]
        return [{ kind: 'tool_result' as const, event: { sessionId: context.sessionId, turnNonce: context.turnNonce, parentToolUseId: context.parentToolUseId, toolUseId: value.tool_use_id, content: value.content, isError: value.is_error === true } }]
      })
    }
    if (message.type !== 'stream_event') return []
    const event = message.event && typeof message.event === 'object' ? message.event as Record<string, unknown> : undefined
    if (!event || typeof event.type !== 'string') return [{ kind: 'ignored', reason: 'stream_event_invalid' }]
    const key = this.blockKey(context, event.index)
    if (event.type === 'content_block_start') {
      const block = event.content_block && typeof event.content_block === 'object' ? event.content_block as Record<string, unknown> : undefined
      if (!block || block.type !== 'tool_use' || typeof block.id !== 'string' || typeof block.name !== 'string') return []
      this.active.set(key, { toolName: block.name, toolUseId: block.id, inputJson: '', oversized: false })
      return []
    }
    if (event.type === 'content_block_delta') {
      const delta = event.delta && typeof event.delta === 'object' ? event.delta as Record<string, unknown> : undefined
      const block = this.active.get(key)
      if (block && delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        if (Buffer.byteLength(block.inputJson) + Buffer.byteLength(delta.partial_json) > MAX_TOOL_INPUT_BYTES) block.oversized = true
        else block.inputJson += delta.partial_json
      }
      return []
    }
    if (event.type === 'content_block_stop') {
      const block = this.active.get(key)
      this.active.delete(key)
      if (!block) return [{ kind: 'ignored', reason: 'stream_tool_use_unknown' }]
      if (block.oversized) return [{ kind: 'ignored', reason: 'stream_tool_use_oversized' }]
      try { return [toolUseEvent(context, { id: block.toolUseId, name: block.toolName, input: JSON.parse(block.inputJson) })] } catch { return [{ kind: 'ignored', reason: 'stream_tool_use_malformed' }] }
    }
    return []
  }
}

export function createPlanExecutionEventAdapter(): PlanExecutionEventAdapter { return new PlanExecutionEventAdapter() }
