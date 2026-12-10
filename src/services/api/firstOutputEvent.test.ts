import { describe, expect, test } from 'bun:test'
import { isFirstTokenStreamEvent } from './firstOutputEvent.js'

describe('isFirstTokenStreamEvent', () => {
  test('ignores protocol envelopes and empty deltas', () => {
    expect(isFirstTokenStreamEvent({ type: 'message_start', message: { id: 'msg_1' } })).toBe(false)
    expect(isFirstTokenStreamEvent({ type: 'ping' })).toBe(false)
    expect(isFirstTokenStreamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })).toBe(false)
    expect(isFirstTokenStreamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })).toBe(false)
    expect(isFirstTokenStreamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: '' } })).toBe(false)
    expect(isFirstTokenStreamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '' } })).toBe(false)
    expect(isFirstTokenStreamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '' } })).toBe(false)
    expect(isFirstTokenStreamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '' } })).toBe(false)
    expect(isFirstTokenStreamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } })).toBe(false)
    expect(isFirstTokenStreamEvent({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })).toBe(false)
    expect(isFirstTokenStreamEvent({ type: 'message_stop' })).toBe(false)
  })

  test('accepts the first real text, thinking, tool-call, or redacted reasoning token', () => {
    expect(isFirstTokenStreamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ' ' } })).toBe(true)
    expect(isFirstTokenStreamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Plan' } })).toBe(true)
    expect(isFirstTokenStreamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{' } })).toBe(true)
    expect(isFirstTokenStreamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'connector_text_delta', connector_text: 'ok' } })).toBe(true)
    expect(isFirstTokenStreamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_time', input: {} } })).toBe(true)
    expect(isFirstTokenStreamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: {} } })).toBe(true)
    expect(isFirstTokenStreamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'redacted_thinking', data: 'encrypted-blob' } })).toBe(true)
    expect(isFirstTokenStreamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Hi' } })).toBe(true)
  })
})

