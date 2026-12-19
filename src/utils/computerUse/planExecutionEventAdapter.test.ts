import { describe, expect, test } from 'bun:test'
import { createPlanExecutionEventAdapter } from './planExecutionEventAdapter.js'

const context = { sessionId: 's1', turnNonce: 'turn-1', parentToolUseId: 'parent-1' }
const input = { recipe: { id: 'r' }, inputs: { x: 1 }, allowed_targets: [] }

describe('plan execution raw event adapter', () => {
  test('maps a complete assistant tool_use and equivalent stream events', () => {
    const complete = createPlanExecutionEventAdapter().ingest({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'computer_run_plan', input }] } }, context)
    const stream = createPlanExecutionEventAdapter(); expect(stream.ingest({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool-1', name: 'computer_run_plan' } } }, context)).toEqual([])
    expect(stream.ingest({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } } }, context)).toEqual([])
    const stopped = stream.ingest({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }, context)
    expect(complete).toEqual(stopped)
  })

  test('maps tool_result text/array JSON and preserves is_error', () => {
    const adapter = createPlanExecutionEventAdapter()
    const text = adapter.ingest({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: '{"ok":true}', is_error: false }] } }, context)
    const array = adapter.ingest({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-2', content: [{ type: 'text', text: '{"ok":false}' }], is_error: true }] } }, context)
    expect(text[0]).toMatchObject({ kind: 'tool_result', event: { toolUseId: 'tool-1', isError: false, parentToolUseId: 'parent-1' } })
    expect(array[0]).toMatchObject({ kind: 'tool_result', event: { toolUseId: 'tool-2', isError: true } })
  })

  test('ignores malformed, unknown, and missing identity events without guessing request IDs', () => {
    const adapter = createPlanExecutionEventAdapter()
    expect(adapter.ingest({ type: 'stream_event', event: { type: 'content_block_stop', index: 9 } }, context)[0]).toEqual({ kind: 'ignored', reason: 'stream_tool_use_unknown' })
    expect(adapter.ingest({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool-1', name: 'computer_run_plan' } } }, context)).toEqual([])
    adapter.ingest({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{' } } }, context)
    expect(adapter.ingest({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }, context)[0]).toEqual({ kind: 'ignored', reason: 'stream_tool_use_malformed' })
    expect(adapter.ingest({ type: 'user', message: { content: [{ type: 'tool_result', content: 'requestId=r1' }] } }, context)[0]).toEqual({ kind: 'ignored', reason: 'tool_result_missing_id' })
    expect(adapter.ingest({ type: 'assistant', message: { content: [{ type: 'tool_use', id: '', name: 'computer_run_plan', input }] } }, context)[0]).toEqual({ kind: 'ignored', reason: 'tool_use_missing_fields' })
  })

  test('rejects missing upper-layer session or turn context', () => {
    const adapter = createPlanExecutionEventAdapter()
    expect(adapter.ingest({ type: 'assistant', message: { content: [] } }, { sessionId: '', turnNonce: 'turn' })).toEqual([{ kind: 'ignored', reason: 'context_or_message_invalid' }])
  })

  test('bounds streamed tool input accumulation', () => {
    const adapter = createPlanExecutionEventAdapter()
    expect(adapter.ingest({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool-large', name: 'computer_run_plan' } } }, context)).toEqual([])
    expect(adapter.ingest({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: 'x'.repeat(70_000) } } }, context)).toEqual([])
    expect(adapter.ingest({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }, context)[0]).toEqual({ kind: 'ignored', reason: 'stream_tool_use_oversized' })
  })
})
